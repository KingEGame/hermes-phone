package expo.modules.hermesbackground

import android.content.Context
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

/**
 * Continues the recording uploads an interruption (reboot, app killed, no link) left behind. It runs without the app
 * being open: [BootReceiver] queues it after boot and after an app update. WorkManager keeps the retries, so a run
 * that finds no link is simply tried again later.
 */
class OutboxResumeWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
  override fun doWork(): Result {
    if (runAttemptCount >= OutboxResumeCore.MAX_RUN_ATTEMPTS) {
      Log.w(TAG, "upload resume: giving up after $runAttemptCount runs; it starts again at the next boot")
      return Result.success()
    }
    return try {
      val r = OutboxResume.run(applicationContext)
      Log.i(TAG, "upload resume: ${r.ok} sent, ${r.failed} failed, unreachable=${r.unreachable}")
      if (r.unreachable) Result.retry() else Result.success()
    } catch (e: Exception) {
      Log.w(TAG, "upload resume: ${e.message}")
      Result.retry()
    }
  }

  companion object {
    private const val TAG = "HermesBackground"

    /**
     * Queue one run. Unique work: a run that is already waiting is kept, so a boot and an update in a row make one run.
     * Throws if WorkManager cannot start (the caller logs it; the upload then waits for the app).
     */
    fun enqueue(context: Context) {
      val request = OneTimeWorkRequest.Builder(OutboxResumeWorker::class.java)
        .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
        .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
        .build()
      WorkManager.getInstance(context)
        .enqueueUniqueWork(OutboxResumeCore.WORK_NAME, ExistingWorkPolicy.KEEP, request)
    }
  }
}
