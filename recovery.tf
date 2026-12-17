# Optional operations configuration. Review project, retention and costs before applying.
variable "project_id" {
  type = string
}
variable "notification_channel" {
  type        = string
  description = "Resource name of an existing, verified Cloud Monitoring channel."
}

resource "google_firestore_backup_schedule" "daily" {
  project   = var.project_id
  database  = "(default)"
  retention = "1209600s"
  daily_recurrence {}
  lifecycle {
    prevent_destroy = true
  }
}

resource "google_monitoring_alert_policy" "security" {
  project               = var.project_id
  display_name          = "THE EYES sensitive changes and upload limits"
  combiner              = "OR"
  notification_channels = [var.notification_channel]

  conditions {
    display_name = "Review account changes, data changes and denied media bursts"
    condition_matched_log {
      filter = <<-FILTER
        resource.type="cloud_run_revision"
        AND (jsonPayload.message="eyes_sensitive_change"
          OR (jsonPayload.message="eyes_media_refused" AND jsonPayload.status=429))
      FILTER
    }
  }

  alert_strategy {
    notification_rate_limit {
      period = "300s"
    }
    auto_close = "1800s"
  }
}
