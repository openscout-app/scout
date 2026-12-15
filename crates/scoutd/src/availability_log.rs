//! Append-only JSONL availability transition log shared with the TypeScript runtime.
//!
//! Each line is a single JSON object terminated by `\n`, written with `O_APPEND`
//! so concurrent writers (`scoutd`, `scout-broker`, apps) never interleave lines
//! under `PIPE_BUF`. All I/O is best-effort and must never fail startup or shutdown.
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub const AVAILABILITY_LOG_ENV: &str = "OPENSCOUT_AVAILABILITY_LOG_PATH";
pub const AVAILABILITY_LOG_FILENAME: &str = "availability-transitions.jsonl";
pub const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;
const MAX_DETAIL_CHARS: usize = 512;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AvailabilityTransition {
    pub ts: u64,
    pub iso: String,
    pub source: String,
    pub component: String,
    pub from: Option<String>,
    pub to: String,
    pub reason: String,
    pub pid: Option<u32>,
    pub detail: String,
}

impl AvailabilityTransition {
    pub fn new(
        source: impl Into<String>,
        component: impl Into<String>,
        from: Option<&str>,
        to: impl Into<String>,
        reason: impl Into<String>,
        pid: Option<u32>,
        detail: impl Into<String>,
    ) -> Self {
        Self::with_timestamp_ms(
            now_epoch_ms(),
            source,
            component,
            from,
            to,
            reason,
            pid,
            detail,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn with_timestamp_ms(
        ts: u64,
        source: impl Into<String>,
        component: impl Into<String>,
        from: Option<&str>,
        to: impl Into<String>,
        reason: impl Into<String>,
        pid: Option<u32>,
        detail: impl Into<String>,
    ) -> Self {
        Self {
            ts,
            iso: format_iso_utc(ts),
            source: source.into(),
            component: component.into(),
            from: from.map(str::to_owned),
            to: to.into(),
            reason: reason.into(),
            pid,
            detail: sanitize_detail(&detail.into()),
        }
    }
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis().min(u128::from(u64::MAX)) as u64)
}

/// Format epoch milliseconds as RFC 3339 / ISO-8601 UTC (`YYYY-MM-DDTHH:MM:SS.mmmZ`),
/// matching JavaScript's `Date.prototype.toISOString()`.
pub fn format_iso_utc(ts_ms: u64) -> String {
    let total_secs = ts_ms / 1_000;
    let millis = ts_ms % 1_000;
    let days = (total_secs / 86_400) as i64;
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Howard Hinnant's civil-from-days algorithm (days since 1970-01-01).
fn civil_from_days(days_since_unix_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_unix_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = y + i64::from(m <= 2);
    (year, m as u32, d as u32)
}

fn sanitize_detail(raw: &str) -> String {
    let collapsed: String = raw
        .chars()
        .map(|ch| match ch {
            '\r' | '\n' | '\t' => ' ',
            other => other,
        })
        .collect();
    let trimmed = collapsed.trim();
    if trimmed.chars().count() <= MAX_DETAIL_CHARS {
        return trimmed.to_string();
    }
    let truncated: String = trimmed.chars().take(MAX_DETAIL_CHARS).collect();
    format!("{truncated}...")
}

pub fn resolve_log_path(support_dir: &Path) -> PathBuf {
    if let Ok(value) = std::env::var(AVAILABILITY_LOG_ENV) {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    support_dir.join("logs").join(AVAILABILITY_LOG_FILENAME)
}

pub fn append_transition(support_dir: &Path, event: &AvailabilityTransition) {
    let path = resolve_log_path(support_dir);
    append_transition_to_path(&path, event, MAX_LOG_BYTES);
}

pub fn append_transition_to_path(path: &Path, event: &AvailabilityTransition, max_bytes: u64) {
    let Ok(mut line) = serde_json::to_string(event) else {
        return;
    };
    line.push('\n');

    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() && fs::create_dir_all(parent).is_err() {
            return;
        }
    }

    if let Ok(meta) = fs::metadata(path) {
        if meta.len() > max_bytes {
            let mut rotated = path.as_os_str().to_os_string();
            rotated.push(".1");
            let _ = fs::rename(path, PathBuf::from(rotated));
        }
    }

    let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) else {
        return;
    };
    let _ = file.write_all(line.as_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static UNIQUE_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let seq = UNIQUE_COUNTER.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "scoutd-availability-log-{label}-{}-{seq}",
            std::process::id()
        ))
    }

    #[test]
    fn formats_iso_utc_timestamps_matching_javascript_to_iso_string() {
        assert_eq!(format_iso_utc(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            format_iso_utc(1_797_275_804_590),
            "2026-12-14T19:16:44.590Z"
        );
        assert_eq!(
            format_iso_utc(1_709_251_199_999),
            "2024-02-29T23:59:59.999Z"
        );
        assert_eq!(
            format_iso_utc(1_709_251_200_000),
            "2024-03-01T00:00:00.000Z"
        );
    }

    #[test]
    fn appends_valid_jsonl_lines_with_expected_schema() {
        let dir = unique_temp_dir("schema");
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join("logs").join(AVAILABILITY_LOG_FILENAME);

        let first = AvailabilityTransition::with_timestamp_ms(
            1_797_275_804_590,
            "scoutd",
            "supervisor",
            None,
            "starting",
            "startup",
            Some(54202),
            "scoutd supervisor\nstarting",
        );
        let second = AvailabilityTransition::with_timestamp_ms(
            1_797_275_805_000,
            "scoutd",
            "base",
            Some("starting"),
            "available",
            "startup",
            Some(54203),
            "Bun base running",
        );

        append_transition_to_path(&path, &first, MAX_LOG_BYTES);
        append_transition_to_path(&path, &second, MAX_LOG_BYTES);

        let content = fs::read_to_string(&path).expect("log file should exist");
        let lines: Vec<&str> = content.lines().collect();
        assert_eq!(lines.len(), 2);

        let parsed_first: serde_json::Value =
            serde_json::from_str(lines[0]).expect("first line valid json");
        assert_eq!(parsed_first["ts"], 1_797_275_804_590u64);
        assert_eq!(parsed_first["iso"], "2026-12-14T19:16:44.590Z");
        assert_eq!(parsed_first["source"], "scoutd");
        assert_eq!(parsed_first["component"], "supervisor");
        assert!(parsed_first["from"].is_null());
        assert_eq!(parsed_first["to"], "starting");
        assert_eq!(parsed_first["reason"], "startup");
        assert_eq!(parsed_first["pid"], 54202);
        assert_eq!(parsed_first["detail"], "scoutd supervisor starting");

        let parsed_second: AvailabilityTransition =
            serde_json::from_str(lines[1]).expect("second line round-trips");
        assert_eq!(parsed_second.from.as_deref(), Some("starting"));
        assert_eq!(parsed_second.to, "available");
        assert_eq!(parsed_second.pid, Some(54203));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rotates_to_dot_one_when_exceeding_max_bytes() {
        let dir = unique_temp_dir("rotate");
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join("logs").join(AVAILABILITY_LOG_FILENAME);

        let event_one = AvailabilityTransition::with_timestamp_ms(
            1_797_275_804_000,
            "scoutd",
            "base",
            Some("available"),
            "unavailable",
            "crash_exit",
            Some(100),
            "first event exceeds tiny threshold",
        );
        let event_two = AvailabilityTransition::with_timestamp_ms(
            1_797_275_805_000,
            "scoutd",
            "base",
            Some("unavailable"),
            "available",
            "restart",
            Some(101),
            "second event starts fresh log",
        );

        // Threshold smaller than one JSONL line forces rotation before the second append.
        append_transition_to_path(&path, &event_one, 64);
        append_transition_to_path(&path, &event_two, 64);

        let rotated = PathBuf::from(format!("{}.1", path.display()));
        assert!(rotated.exists(), "rotated .1 archive should exist");
        let rotated_content = fs::read_to_string(&rotated).unwrap();
        let active_content = fs::read_to_string(&path).unwrap();
        assert_eq!(rotated_content.lines().count(), 1);
        assert_eq!(active_content.lines().count(), 1);
        assert!(rotated_content.contains("first event exceeds tiny threshold"));
        assert!(active_content.contains("second event starts fresh log"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unwritable_path_is_non_fatal() {
        let dir = unique_temp_dir("unwritable");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        // Create a regular file where a parent directory is expected so create_dir_all fails.
        let blocker = dir.join("not-a-dir");
        fs::write(&blocker, "occupied").unwrap();
        let bad_path = blocker.join("availability-transitions.jsonl");

        let event = AvailabilityTransition::with_timestamp_ms(
            1_797_275_804_000,
            "scoutd",
            "supervisor",
            None,
            "starting",
            "startup",
            Some(1),
            "should not panic",
        );

        append_transition_to_path(&bad_path, &event, MAX_LOG_BYTES);
        assert!(!bad_path.exists());

        let _ = fs::remove_dir_all(&dir);
    }
}
