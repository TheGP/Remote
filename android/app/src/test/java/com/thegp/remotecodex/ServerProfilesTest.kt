package com.thegp.remotecodex

import org.junit.Assert.*
import org.junit.Test

class ServerProfilesTest {
    private val fingerprint = "SHA256:" + "a".repeat(43)
    private val legacy = mapOf("host" to "alpha", "user" to "user", "port" to 2022,
        "fingerprint" to fingerprint, "imported-key" to "sealed-key", "key-passphrase" to "sealed-password")
    private val initial = ServerProfiles.read(legacy)
    private val original = initial.selected!!
    private val other = Profile("beta", "root", 22, "SHA256:" + "b".repeat(43))
    private fun restore(servers: ServerProfiles) = ServerProfiles.read(mapOf("servers" to servers.encode()))

    @Test fun retriesNetworkFailuresButNotHostOrAuthenticationErrors() {
        assertTrue(com.jcraft.jsch.JSchException("SSH", java.net.ConnectException()).isNetworkFailure())
        assertTrue(java.net.SocketTimeoutException().isNetworkFailure())
        assertTrue(java.net.UnknownHostException().isNetworkFailure())
        assertFalse(UntrustedServer(fingerprint, false).isNetworkFailure())
        assertFalse(com.jcraft.jsch.JSchException("Auth fail").isNetworkFailure())
    }

    @Test fun retriesWhenSshDropsBeforeOpeningTheChannel() {
        val session = com.jcraft.jsch.JSch().getSession("fixture", "localhost", 22)
        val failure = assertThrows(com.jcraft.jsch.JSchException::class.java) { session.openChannel("exec") }
        assertTrue(failure.isNetworkFailure())
    }

    @Test fun retriesSshChannelTimeoutsButNotRejections() {
        fun retries(message: String, exitStatus: Int = -1) =
            companionStartFailure(com.jcraft.jsch.JSchException(message), exitStatus).isNetworkFailure()

        assertTrue(retries("channel request: timeout"))
        assertTrue(retries("channel is not opened."))
        assertTrue(retries("session is down"))
        assertFalse(retries("channel is not opened.", 1))
        assertFalse(retries("failed to send channel request"))
    }

    @Test fun retriesDroppedConnectionsBeforeTheFirstReplyButNotStartupErrors() {
        assertTrue(shouldRetryCompanion(false, null, -1, emptyList()))
        assertTrue(shouldRetryCompanion(false, java.net.SocketTimeoutException(), -1, emptyList()))
        assertFalse(shouldRetryCompanion(false, null, -1, listOf("Cannot find module relay.cjs")))
        assertFalse(shouldRetryCompanion(false, null, 127, emptyList()))
        assertFalse(shouldRetryCompanion(false, IllegalStateException(), -1, emptyList()))
        assertTrue(shouldRetryCompanion(true, null, 0, emptyList()))
    }

    @Test fun upgradeKeepsLegacyAccountKeyAndStorage() {
        assertEquals("appassets.androidplatform.net", initial.assetHost)
        assertEquals(Profile("alpha", "user", 2022, fingerprint, ImportedKey("sealed-key", "sealed-password"), true), original.profile)
        assertEquals(initial, restore(initial))
        assertFalse(ServerProfiles.read(legacy + ("legacy-fingerprint" to false)).selected!!.profile.legacyFingerprint)
    }

    @Test fun newProfilesHaveSeparateStableStorageOrigins() {
        val empty = ServerProfiles.read(emptyMap<String, Any>())
        val first = restore(empty.save(null, "First", other))
        val second = restore(first.save(null, "Second", other.copy(user = "another")))
        assertNotEquals(first.assetHost, second.assetHost)
        assertNotEquals(initial.assetHost, first.assetHost)
        assertNotEquals(empty.assetHost, second.assetHost)
        assertEquals(first.assetHost, restore(second.copy(current = first.current)).assetHost)
        val readded = restore(first.remove(first.selected!!).save(null, "First", other))
        assertNotEquals(first.assetHost, readded.assetHost)
    }

    @Test fun switchingAndRemovingOnlyAffectsTheSelectedServer() {
        val both = restore(initial.save(null, "Work", other))
        assertEquals(other, both.selected!!.profile)
        assertEquals("Work", both.selected!!.title)
        assertNotEquals(initial.assetHost, both.assetHost)
        val back = restore(both.copy(current = original.id))
        assertEquals(original, back.selected)
        assertEquals(initial.assetHost, back.assetHost)
        assertEquals(initial, restore(back.remove(both.selected!!)))
        val removed = restore(back.remove(original))
        assertNull(removed.selected)
        assertEquals("unpaired.appassets.androidplatform.net", removed.assetHost)
        assertFalse(removed.encode().contains("sealed-key"))
        assertEquals(listOf(both.selected), removed.entries)
        assertNull(restore(removed.remove(both.selected!!)).selected)
    }

    @Test fun hostnameCaseKeepsAccountButUsernameCaseMatters() {
        val edited = SavedServer.candidate(original, "Alpha", "user", 2022, true)
        assertEquals(original.profile.copy(host = "Alpha"), edited)
        assertTrue(original.matchesAccount(edited))
        assertEquals(initial.assetHost, restore(initial.save(original, "", edited)).assetHost)
        val otherUser = SavedServer.candidate(original, "Alpha", "User", 2022, true)
        assertNull(otherUser.importedKey)
        assertNotEquals(initial.assetHost, initial.save(original, "", otherUser).assetHost)
    }

    @Test fun customPortsUseOnePairOfBracketsForIPv6() {
        for (host in listOf("::1", "[::1]")) {
            assertEquals("user@[::1]:2022", original.copy(profile = original.profile.copy(host = host)).address)
        }
        assertEquals("user@alpha:2022", original.address)
        assertEquals("user@::1", original.copy(profile = original.profile.copy(host = "::1", port = 22)).address)
    }

    @Test fun ipv6BracketsKeepCredentialsTrustAndStorage() {
        val saved = ServerProfiles.read(legacy + ("host" to "[::1]"))
        val server = saved.selected!!
        val edited = SavedServer.candidate(server, "::1", "user", 2022, true)
        assertEquals(server.profile.copy(host = "::1"), edited)
        assertTrue(server.matchesAccount(edited))
        val reopened = restore(saved.save(server, "", edited))
        assertEquals(saved.assetHost, reopened.assetHost)
        assertTrue(reopened.selected!!.matchesAccount(server.profile))
        assertFalse(server.matchesAccount(edited.copy(host = "::2")))
    }

    @Test fun endpointEditsIsolateCredentialsTrustAndDrafts() {
        val renamed = initial.save(original, "Alpha", original.profile)
        assertEquals(initial.assetHost, renamed.assetHost)
        val same = SavedServer.candidate(original, "alpha", "user", 2022, true)
        assertEquals(original.profile, same)
        assertNull(SavedServer.candidate(original, "alpha", "user", 2022, false).importedKey)
        for (changed in listOf(SavedServer.candidate(original, "alpha", "user", 22, true),
            SavedServer.candidate(original, "beta", "user", 2022, true),
            SavedServer.candidate(original, "alpha", "other", 2022, true))) {
            assertNull(changed.importedKey)
            assertEquals(if (changed.user == "other") fingerprint else "", changed.fingerprint)
            val replaced = restore(initial.save(original, "", changed))
            assertEquals(1, replaced.entries.size)
            assertNotEquals(initial.assetHost, replaced.assetHost)
            assertEquals(changed, replaced.selected!!.profile)
        }
    }
}
