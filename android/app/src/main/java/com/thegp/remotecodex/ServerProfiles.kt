package com.thegp.remotecodex

import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

internal data class SavedServer(val id: String, val name: String, val profile: Profile) {
    val address get() = with(profile) {
        when {
            port == 22 -> "$user@$host"
            ':' in host -> "$user@[${sshHost(host)}]:$port"
            else -> "$user@$host:$port"
        }
    }
    val title get() = name.ifBlank { address }
    fun matchesHost(host: String, port: Int) = profile.port == port && sshHost(profile.host).equals(sshHost(host), ignoreCase = true)
    fun matchesAccount(other: Profile) = matchesHost(other.host, other.port) && profile.user == other.user

    companion object {
        fun candidate(previous: SavedServer?, host: String, user: String, port: Int, keepKey: Boolean): Profile {
            val server = previous?.takeIf { it.matchesHost(host, port) }?.profile
            return Profile(host, user, port, server?.fingerprint.orEmpty(),
                server?.takeIf { keepKey && it.user == user }?.importedKey, server?.legacyFingerprint == true)
        }
    }
}

internal data class ServerProfiles(val entries: List<SavedServer>, val current: String?) {
    val selected get() = entries.find { it.id == current }

    // Only the original account can access the old WebView storage origin.
    val assetHost get() = when (val id = selected?.id) {
        null -> "unpaired.appassets.androidplatform.net"
        "legacy" -> "appassets.androidplatform.net"
        else -> "$id.appassets.androidplatform.net"
    }

    fun save(previous: SavedServer?, name: String, profile: Profile): ServerProfiles {
        val sameAccount = previous?.takeIf { it.matchesAccount(profile) }
        val server = SavedServer(sameAccount?.id ?: UUID.randomUUID().toString(), name, profile)
        val updated = if (previous == null) entries + server else entries.map { if (it.id == previous.id) server else it }
        return ServerProfiles(updated, server.id)
    }

    fun remove(server: SavedServer) = ServerProfiles(entries - server, current?.takeUnless { it == server.id })

    fun encode(): String {
        val profiles = JSONArray()
        for (entry in entries) with(entry.profile) {
            profiles.put(JSONObject().put("id", entry.id).put("name", entry.name)
                .put("host", host).put("user", user).put("port", port).put("fingerprint", fingerprint)
                .put("legacy-fingerprint", legacyFingerprint).put("imported-key", importedKey?.privateKey)
                .put("key-passphrase", importedKey?.passphrase))
        }
        return JSONObject().put("profiles", profiles).put("current", current).toString()
    }

    companion object {
        fun read(values: Map<String, *>): ServerProfiles {
            val saved = values["servers"] as? String
            if (saved == null) {
                if (values["host"] == null) return ServerProfiles(emptyList(), null)
                return ServerProfiles(listOf(SavedServer("legacy", "", decode(JSONObject(values)))), "legacy")
            }
            val data = JSONObject(saved)
            val profiles = data.getJSONArray("profiles")
            return ServerProfiles(List(profiles.length()) {
                val entry = profiles.getJSONObject(it)
                SavedServer(entry.getString("id"), entry.getString("name"), decode(entry))
            }, data.optString("current").ifEmpty { null })
        }

        private fun decode(entry: JSONObject): Profile {
            val fingerprint = entry.optString("fingerprint")
            val key = entry.optString("imported-key").takeIf { it.isNotEmpty() }?.let {
                ImportedKey(it, entry.optString("key-passphrase").ifEmpty { null })
            }
            return Profile(entry.getString("host"), entry.optString("user"), entry.optInt("port", 22),
                fingerprint, key, fingerprint.isNotEmpty() && entry.optBoolean("legacy-fingerprint", true))
        }
    }
}
