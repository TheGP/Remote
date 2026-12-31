package com.thegp.remotecodex

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent

class WorkflowService : Service() {
    override fun onCreate() {
        super.onCreate()
        startForeground(1, notification(this, "Workflow in progress", true))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int) = START_NOT_STICKY
    override fun onBind(intent: Intent?) = null

    companion object {
        private fun notification(context: Context, title: String, ongoing: Boolean): Notification {
            val channel = NotificationChannel("workflows", "Workflows", NotificationManager.IMPORTANCE_LOW)
            context.getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
            val open = Intent(context, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            return Notification.Builder(context, channel.id)
                .setSmallIcon(R.drawable.ic_workflow)
                .setContentTitle(title)
                .setContentText("Tap to return to Remote")
                .setContentIntent(PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE))
                .setOngoing(ongoing)
                .setAutoCancel(!ongoing)
                .build()
        }

        fun finished(context: Context, completed: Boolean) {
            val manager = context.getSystemService(NotificationManager::class.java)
            val title = if (completed) "Workflow complete" else "Workflow stopped"
            if (manager.areNotificationsEnabled()) manager.notify(2, notification(context, title, false))
        }
    }
}
