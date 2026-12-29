package expo.modules.hermesbackground

import android.content.Context
import android.util.Base64
import android.util.Log
import okhttp3.OkHttpClient
import java.io.ByteArrayInputStream
import java.security.KeyStore
import java.security.SecureRandom
import java.security.cert.CertificateFactory
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

/**
 * Bridge TLS trust, shared by every OkHttp client this module creates (foreground
 * socket + background service).
 *
 * The PC's phone bridge serves HTTPS with a chain issued by a per-machine root CA
 * (`root-ca.pem` next to the leaf in `~/.hermes/phone_bridge/tls/`). The app ships
 * that root CA in `res/raw/bridge_root_ca.pem` and verifies the server's chain
 * against it, relying on the standard hostname check for the leaf's SANs.
 *
 * We deliberately do NOT pin the leaf fingerprint: the leaf is re-issued by the PC
 * whenever its advertised addresses change (new Wi-Fi IP, new Tailscale IP), so a
 * pinned leaf would break the bridge every time the PC roams. Pinning the stable
 * root CA is the T16+ trust model on both ends.
 */
internal object TrustedTls {
  private const val TAG = "HermesTls"

  @Volatile private var trustManager: X509TrustManager? = null

  /** Build an OkHttp client that trusts the bridge root CA (system CAs still apply elsewhere). */
  fun client(ctx: Context): OkHttpClient {
    val builder = OkHttpClient.Builder()
      .connectTimeout(5, TimeUnit.SECONDS)
      .readTimeout(0, TimeUnit.MILLISECONDS)
      .pingInterval(30, TimeUnit.SECONDS)
    val tm = trustManager(ctx)
    if (tm != null) {
      val ssl = SSLContext.getInstance("TLS")
      ssl.init(null, arrayOf(tm), SecureRandom())
      builder.sslSocketFactory(ssl.socketFactory, tm)
    }
    return builder.build()
  }

  /** Load the bundled root CA once; null when it cannot be read (clients then fall back to system trust). */
  @Synchronized
  fun trustManager(ctx: Context): X509TrustManager? {
    trustManager?.let { return it }
    return try {
      val res = ctx.resources.getIdentifier("bridge_root_ca", "raw", ctx.packageName)
      require(res != 0) { "res/raw/bridge_root_ca.pem missing" }
      val pem = ctx.resources.openRawResource(res).bufferedReader().use { it.readText() }
      val clean = pem
        .replace(Regex("-----BEGIN CERTIFICATE-----"), "")
        .replace(Regex("-----END CERTIFICATE-----"), "")
        .replace(Regex("\\s"), "")
      val der = Base64.decode(clean, Base64.DEFAULT)
      val cert = CertificateFactory.getInstance("X.509").generateCertificate(ByteArrayInputStream(der))
      val ks = KeyStore.getInstance("PKCS12").apply {
        load(null, null)
        setCertificateEntry("hermes-bridge-root", cert)
      }
      val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
      tmf.init(ks)
      val tm = tmf.trustManagers.first { it is X509TrustManager } as X509TrustManager
      trustManager = tm
      Log.i(TAG, "bridge root CA loaded (${der.size} bytes of DER)")
      tm
    } catch (e: Exception) {
      Log.w(TAG, "bridge root CA unavailable, falling back to system trust: ${e.message}")
      null
    }
  }
}
