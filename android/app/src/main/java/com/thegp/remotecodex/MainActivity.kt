package com.thegp.remotecodex

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.text.method.PasswordTransformationMethod
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.inputmethod.EditorInfo
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.IOException
import java.util.concurrent.Executors

private const val assetHost = "appassets.androidplatform.net"
private const val assetOrigin = "https://" + assetHost
private const val appPage = assetOrigin + "/assets/index.html"
private const val selectKeyRequest = 1
private const val microphoneRequest = 2

class MainActivity : Activity() {
    private lateinit var web: WebView
    private val worker = Executors.newSingleThreadExecutor()
    private val profileStore by lazy { getSharedPreferences("server-profile", MODE_PRIVATE) }
    private val tools by lazy { MobileTools(this) }
    private val pairingKey by lazy { PairingKey(this) }
    private val dictation by lazy { Dictation.of(this) }
    private var microphoneAllowed: ((Boolean) -> Unit)? = null
    private var transport: SshTransport? = null
    private var transportError: String? = null
    private var runningWorkflow = false
    private val workflowService by lazy { Intent(this, WorkflowService::class.java) }
    private var pairing = false
    private var keySelected: ((Uri) -> Unit)? = null
    private var trustDialog: AlertDialog? = null
    @Volatile private var foreground = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            setContentView(TextView(this).apply { text = "Update Android System WebView to open Remote." })
            return
        }
        web = WebView(this)
        val root = FrameLayout(this)
        root.addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        setContentView(root)
        if (Build.VERSION.SDK_INT >= 30) {
            root.setOnApplyWindowInsetsListener { view, insets ->
                val padding = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
                view.setPadding(padding.left, padding.top, padding.right, padding.bottom)
                insets
            }
        }
        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
        web.settings.apply {
            javaScriptEnabled = true
            mediaPlaybackRequiresUserGesture = false
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            javaScriptCanOpenWindowsAutomatically = false
        }
        web.webChromeClient = WebChromeClient()
        web.webViewClient = object : WebViewClientCompat() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse =
                loader.shouldInterceptRequest(request.url)
                    ?: WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(byteArrayOf()))
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = request.url.toString() != appPage
        }
        WebViewCompat.addWebMessageListener(web, "remoteAndroid", setOf(assetOrigin)) { _, message, sourceOrigin, mainFrame, reply ->
            if (mainFrame && sourceOrigin.scheme == "https" && sourceOrigin.host == assetHost && sourceOrigin.port in listOf(-1, 443)) {
                val value = message.data
                if (value != null && value.length <= 2 * maxRequestBytes) onMessage(value, reply)
            }
        }
        WebViewCompat.addDocumentStartJavaScript(web, "window.remoteCodexMobile = true;", setOf(assetOrigin))
        web.loadUrl(appPage)
        if (loadProfile() == null) showPairing()
    }

    private fun reloadSession() {
        if (runningWorkflow) stopService(workflowService)
        runningWorkflow = false
        web.reload()
    }

    private fun loadProfile(): Profile? {
        val host = profileStore.getString("host", null) ?: return null
        val importedKey = profileStore.getString("imported-key", null)?.let {
            ImportedKey(it, profileStore.getString("key-passphrase", null))
        }
        val fingerprint = profileStore.getString("fingerprint", "").orEmpty()
        return Profile(host, profileStore.getString("user", "")!!, profileStore.getInt("port", 22),
            fingerprint, importedKey, fingerprint.isNotEmpty() && profileStore.getBoolean("legacy-fingerprint", true))
    }

    private fun saveProfile(profile: Profile) {
        profileStore.edit().putString("host", profile.host).putString("user", profile.user).putInt("port", profile.port)
            .putString("fingerprint", profile.fingerprint).putString("imported-key", profile.importedKey?.privateKey)
            .putString("key-passphrase", profile.importedKey?.passphrase).putBoolean("legacy-fingerprint", profile.legacyFingerprint).apply()
    }

    private fun sshTransport(profile: Profile) = SshTransport(profile) { pairingKey.configure(it, profile.importedKey) }

    private fun confirmHost(profile: Profile, host: UntrustedServer, onCancel: () -> Unit = {}, onTrust: (Profile) -> Unit) {
        if (!foreground || isDestroyed || trustDialog != null) { onCancel(); return }
        val fingerprint = host.fingerprint
        val changed = profile.fingerprint.isNotEmpty()
        val message = if (changed) "The identity of ${profile.host}:${profile.port} changed. Verify the new fingerprint with your server before trusting it.\n\nPrevious\n${profile.fingerprint}\n\nNew\n$fingerprint"
            else "Confirm the SSH fingerprint for ${profile.host}:${profile.port}.\n\n$fingerprint"
        var trusted = false
        val dialog = AlertDialog.Builder(this).setTitle(if (changed) "SSH server identity changed" else "Trust this SSH server?")
            .setMessage(message).setNegativeButton("Cancel", null)
            .setPositiveButton("Trust and connect") { _, _ -> trusted = true }.create()
        trustDialog = dialog
        dialog.setOnDismissListener {
            trustDialog = null
            if (trusted && foreground && !isDestroyed) onTrust(profile.copy(fingerprint = fingerprint, legacyFingerprint = host.legacyFingerprint))
            else onCancel()
        }
        dialog.show()
    }

    private fun readPrivateKey(file: Uri): ByteArray {
        val raw = ByteArray(maxPrivateKeyBytes + 1)
        try {
            val size = contentResolver.openInputStream(file)?.use { input ->
                var length = 0
                while (length < raw.size) {
                    val read = input.read(raw, length, raw.size - length)
                    if (read < 0) break
                    length += read
                }
                length
            } ?: error("Could not read the private key file.")
            return raw.copyOf(size)
        } finally {
            raw.fill(0)
        }
    }

    private fun onMessage(value: String, reply: JavaScriptReplyProxy) {
        val request = try { JSONObject(value) } catch (_: Exception) { return }
        val id = request.optLong("id", 0)
        if (id <= 0) return
        val data = request.optJSONObject("params") ?: JSONObject()
        when (request.optString("method")) {
            "app/settings" -> answer(reply, id, JSONObject().put("configured", loadProfile() != null).put("router", tools.configured))
            "app/notifications" -> {
                startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
                answer(reply, id)
            }
            "app/workflow" -> {
                val active = data.optBoolean("active")
                if (active != runningWorkflow) {
                    if (active) {
                        try {
                            check(foreground)
                            startForegroundService(workflowService)
                        } catch (_: RuntimeException) {
                            answer(reply, id, error = "Keep Remote open. Android could not start the background workflow service.")
                            return
                        }
                    } else {
                        stopService(workflowService)
                    }
                    runningWorkflow = active
                    if (!foreground && !active) pauseSession()
                }
                answer(reply, id)
            }
            "app/workflowFinished" -> {
                if (!foreground) WorkflowService.finished(this, data.optBoolean("completed"))
                answer(reply, id)
            }
            "app/routerKey" -> tools.configure { answer(reply, id, it) }
            "app/cancelRouter" -> tools.cancelRouter(data.optLong("id"))
            "app/router", "app/import", "app/export", "app/image" ->
                tools.handle(id, request.getString("method"), data) { result, error -> answer(reply, id, result, error) }
            "app/logo" -> runCatching { chooseLogo(data.optString("name")) }
                .fold({ answer(reply, id, it) }, { answer(reply, id, error = "Android could not change the logo.") })
            "app/pair" -> { showPairing(); answer(reply, id, JSONObject.NULL) }
            "app/copy" -> {
                getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Remote", data.optString("text")))
                answer(reply, id, JSONObject.NULL)
            }
            "app/openLink" -> {
                val target = Uri.parse(data.optString("href"))
                if (target.scheme !in listOf("http", "https") || target.host.isNullOrBlank()) {
                    answer(reply, id, error = "Open this workspace file on the connected desktop.")
                    return
                }
                try { startActivity(Intent(Intent.ACTION_VIEW, target)); answer(reply, id, JSONObject.NULL) }
                catch (_: Exception) { answer(reply, id, error = "Could not open the link.") }
            }
            "app/dictation" -> {
                dictation.onChange = { status ->
                    web.keepScreenOn = dictation.listening
                    post(reply, JSONObject().put("notification", JSONObject().put("method", "dictation/changed").put("params", status)).toString())
                }
                dictation.act(data.optString("action"), ::askForMicrophone)
                web.keepScreenOn = dictation.listening
                answer(reply, id, dictation.status())
            }
            "app/connect" -> {
                val options = loadProfile()
                if (options == null) { answer(reply, id, false); return }
                worker.execute {
                    var next: SshTransport? = null
                    try {
                        check(foreground) { "Open the app to connect." }
                        transport?.close()
                        transportError = null
                        next = sshTransport(options)
                        val session = next
                        transport = session
                        session.open({ line ->
                            if (!worker.isShutdown) worker.execute { if (transport === session) post(reply, line) }
                        }, { message ->
                            if (!worker.isShutdown) worker.execute { if (transport === session) disconnect(reply, message) }
                        })
                        answer(reply, id, true)
                    } catch (failure: Exception) {
                        next?.close()
                        transport = null
                        answer(reply, id, error = failure.message ?: "Could not connect to the SSH server.")
                        if (failure is UntrustedServer) runOnUiThread {
                            if (!pairing && loadProfile() == options) confirmHost(options, failure) { trusted ->
                                if (loadProfile() == options) {
                                    saveProfile(trusted)
                                    reloadSession()
                                }
                            }
                        }
                    }
                }
            }
            else -> worker.execute {
                try {
                    val session = transport ?: error(transportError ?: "Connect to the shared server first.")
                    session.send(value)
                } catch (failure: IOException) {
                    answer(reply, id, error = failure.message ?: "SSH write interrupted.", deliveryUnknown = true)
                } catch (failure: Exception) { answer(reply, id, error = failure.message ?: "Could not send the request.") }
            }
        }
    }

    /** Each logo is an entry of its own for the home screen, and only the chosen one is switched on. */
    private fun chooseLogo(name: String): String {
        val classic = ComponentName(this, "com.thegp.remotecodex.LogoClassic")
        val clover = ComponentName(this, "com.thegp.remotecodex.LogoClover")
        if (name.isNotEmpty()) {
            require(name == "classic" || name == "clover")
            val (shown, hidden) = if (name == "clover") clover to classic else classic to clover
            packageManager.setComponentEnabledSetting(shown, PackageManager.COMPONENT_ENABLED_STATE_ENABLED, PackageManager.DONT_KILL_APP)
            packageManager.setComponentEnabledSetting(hidden, PackageManager.COMPONENT_ENABLED_STATE_DISABLED, PackageManager.DONT_KILL_APP)
        }
        return if (packageManager.getComponentEnabledSetting(clover) == PackageManager.COMPONENT_ENABLED_STATE_ENABLED) "clover" else "classic"
    }

    private fun askForMicrophone(answer: (Boolean) -> Unit) {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) { answer(true); return }
        microphoneAllowed = answer
        requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), microphoneRequest)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != microphoneRequest) return
        // An empty answer means that the question was interrupted, not refused.
        if (grantResults.isNotEmpty()) microphoneAllowed?.invoke(grantResults[0] == PackageManager.PERMISSION_GRANTED)
        microphoneAllowed = null
    }

    private fun answer(reply: JavaScriptReplyProxy, id: Long, result: Any = JSONObject.NULL, error: String? = null, deliveryUnknown: Boolean = false) {
        val message = JSONObject().put("id", id)
        if (error == null) message.put("result", result) else message.put("error", error)
        if (deliveryUnknown) message.put("deliveryUnknown", true)
        post(reply, message.toString())
    }

    private fun post(reply: JavaScriptReplyProxy, text: String) {
        runOnUiThread { if (!isDestroyed) reply.postMessage(text) }
    }

    private fun disconnect(reply: JavaScriptReplyProxy, message: String) {
        val previous = transport
        transport = null
        transportError = message
        previous?.close()
        post(reply, JSONObject().put("notification", JSONObject().put("method", "connection/closed")
            .put("params", JSONObject().put("message", message))).toString())
    }

    override fun onStart() {
        super.onStart()
        foreground = true
    }

    override fun onResume() {
        super.onResume()
        if (::web.isInitialized) {
            web.onResume()
            web.evaluateJavascript("window.resumeRemoteAndroid?.()", null)
        }
    }

    override fun onStop() {
        foreground = false
        // Android gives the microphone to apps on screen only. What was said so far is still written down.
        dictation.stop()
        if (!runningWorkflow) pauseSession()
        super.onStop()
    }

    private fun pauseSession() {
        if (tools.picking) { web.onPause(); return }
        if (::web.isInitialized) {
            web.evaluateJavascript("window.pauseRemoteAndroid?.()", null)
            web.onPause()
        }
        worker.execute { val previous = transport; transport = null; previous?.close() }
    }

    override fun onDestroy() {
        if (runningWorkflow) stopService(workflowService)
        trustDialog?.dismiss()
        if (!isChangingConfigurations) dictation.onChange = null
        if (::web.isInitialized) web.destroy()
        tools.close()
        worker.execute { transport?.close() }
        worker.shutdown()
        super.onDestroy()
    }

    @Deprecated("Uses the platform file picker result on Activity")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        tools.result(requestCode, if (resultCode == RESULT_OK) data?.data else null)
        if (requestCode == selectKeyRequest && resultCode == RESULT_OK) data?.data?.let { keySelected?.invoke(it) }
    }

    private fun showPairing() {
        if (pairing) return
        pairing = true
        val profile = loadProfile()
        val fields = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val pad = (20 * resources.displayMetrics.density).toInt()
            setPadding(pad, pad, pad, 0)
        }
        fun field(label: String, value: String, type: Int): EditText {
            fields.addView(TextView(this).apply { text = label })
            return EditText(this).apply {
                setSingleLine()
                inputType = type
                contentDescription = label
                setText(value)
                fields.addView(this, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
            }
        }
        val text = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
        val host = field("Server host or IP", profile?.host.orEmpty(), text)
        val user = field("SSH username", profile?.user.orEmpty(), text)
        val port = field("SSH port", (profile?.port ?: 22).toString(), InputType.TYPE_CLASS_NUMBER)
        var importedFile: Uri? = null
        var keepKey = profile?.importedKey != null
        val keyStatus = TextView(this).apply { this.text = if (keepKey) "Using saved private key" else "Using this phone’s generated key" }
        fields.addView(keyStatus)
        val chooseKey = Button(this).apply { this.text = "Import SSH private key" }
        fields.addView(chooseKey)
        val pasteKey = Button(this).apply { this.text = "Paste SSH private key" }
        fields.addView(pasteKey)
        val phoneKey = Button(this).apply { this.text = "Use phone’s generated key" }
        fields.addView(phoneKey)
        val pastedKey = EditText(this).apply {
            hint = "SSH private key"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD or InputType.TYPE_TEXT_FLAG_MULTI_LINE
            transformationMethod = PasswordTransformationMethod.getInstance()
            imeOptions = EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
            importantForAutofill = ViewGroup.IMPORTANT_FOR_AUTOFILL_NO
            isSaveEnabled = false
            minLines = 3
            maxLines = 5
            visibility = ViewGroup.GONE
        }
        fields.addView(pastedKey)
        val passphrase = EditText(this).apply {
            hint = "Private key passphrase (if encrypted)"
            contentDescription = hint
            setSingleLine(true)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            importantForAutofill = ViewGroup.IMPORTANT_FOR_AUTOFILL_NO
            visibility = ViewGroup.GONE
        }
        fields.addView(passphrase)
        keySelected = { uri ->
            importedFile = uri
            pastedKey.text.clear()
            pastedKey.visibility = ViewGroup.GONE
            passphrase.text.clear()
            keyStatus.text = "New private key selected"
            passphrase.visibility = ViewGroup.VISIBLE
        }
        chooseKey.setOnClickListener {
            val picker = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
            @Suppress("DEPRECATION")
            startActivityForResult(picker, selectKeyRequest)
        }
        pasteKey.setOnClickListener {
            importedFile = null
            keyStatus.text = "Using pasted private key"
            passphrase.text.clear()
            passphrase.visibility = ViewGroup.VISIBLE
            pastedKey.visibility = ViewGroup.VISIBLE
            pastedKey.requestFocus()
            pastedKey.selectAll()
            pastedKey.onTextContextMenuItem(android.R.id.pasteAsPlainText)
        }
        phoneKey.setOnClickListener {
            importedFile = null
            keepKey = false
            keyStatus.text = "Using this phone’s generated key"
            pastedKey.text.clear()
            pastedKey.visibility = ViewGroup.GONE
            passphrase.text.clear()
            passphrase.visibility = ViewGroup.GONE
        }
        val dialog = AlertDialog.Builder(this).setTitle("Shared Codex server")
            .setView(ScrollView(this).apply { addView(fields) })
            .setNegativeButton("Cancel", null).setNeutralButton("Copy public key", null).setPositiveButton("Connect", null).create()
        dialog.setOnDismissListener {
            pastedKey.text.clear()
            passphrase.text.clear()
            keySelected = null
            pairing = false
        }
        dialog.show()
        val connect = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
        fun enablePairingFields(enabled: Boolean) {
            connect.isEnabled = enabled
            chooseKey.isEnabled = enabled
            pasteKey.isEnabled = enabled
            pastedKey.isEnabled = enabled
            passphrase.isEnabled = enabled
            phoneKey.isEnabled = enabled
        }
        fun checkConnection(profile: Profile, file: Uri? = null, pasted: ByteArray? = null, password: ByteArray = byteArrayOf()) {
            worker.execute {
                var candidate = profile
                val result = runCatching {
                    var raw = pasted
                    try {
                        if (file != null) raw = readPrivateKey(file)
                        if (raw != null) candidate = profile.copy(importedKey = pairingKey.importKey(raw, password))
                    } finally {
                        raw?.fill(0)
                        password.fill(0)
                    }
                    val session = sshTransport(candidate)
                    try {
                        session.authenticate()
                        candidate.copy(legacyFingerprint = session.legacyFingerprint)
                    } finally { session.close() }
                }
                runOnUiThread {
                    if (!dialog.isShowing || isDestroyed) return@runOnUiThread
                    result.onSuccess { saved ->
                        saveProfile(saved)
                        worker.execute { val previous = transport; transport = null; previous?.close() }
                        dialog.dismiss()
                        reloadSession()
                    }.onFailure { failure ->
                        if (failure is UntrustedServer) {
                            confirmHost(candidate, failure, { enablePairingFields(true) }) { trusted ->
                                if (dialog.isShowing) checkConnection(trusted)
                            }
                        } else {
                            keyStatus.text = failure.message ?: "Could not connect to the SSH server."
                            enablePairingFields(true)
                        }
                    }
                }
            }
        }
        dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener {
            worker.execute {
                val key = runCatching { pairingKey.publicKey() }
                runOnUiThread {
                    key.onSuccess {
                        getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("SSH public key", it))
                    }.onFailure { keyStatus.text = "Could not generate the phone’s SSH key." }
                }
            }
        }
        connect.setOnClickListener {
            val nextHost = host.text.toString().trim()
            val nextUser = user.text.toString().trim()
            val nextPort = port.text.toString().toIntOrNull() ?: 0
            val previousServer = profile?.takeIf { it.host == nextHost && it.port == nextPort }
            val file = importedFile
            val usePastedKey = pastedKey.visibility == ViewGroup.VISIBLE
            val storedKey = previousServer?.takeIf { keepKey && it.user == nextUser }?.importedKey
            val next = Profile(nextHost, nextUser, nextPort, previousServer?.fingerprint.orEmpty(), storedKey,
                previousServer?.legacyFingerprint == true)
            try { next.validate() } catch (error: Exception) { keyStatus.text = error.message; return@setOnClickListener }
            if (file == null && !usePastedKey && keepKey && storedKey == null) {
                keyStatus.text = "Import a key for this SSH account or use the phone’s generated key."
                return@setOnClickListener
            }
            val pasted = if (usePastedKey) {
                try { encodePastedPrivateKey(pastedKey.text) }
                catch (failure: IllegalArgumentException) {
                    pastedKey.error = failure.message
                    return@setOnClickListener
                }
            } else null
            enablePairingFields(false)
            checkConnection(next, file, pasted, passphrase.text.toString().toByteArray())
        }
    }
}
