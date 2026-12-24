//! 本机时区偏移与本地时间转换（不引入第三方依赖，不使用 unsafe）。
//!
//! Windows 下一次性读取系统时区的调整规则（含夏令时切换规则），据此计算任意
//! UTC 时刻的真实偏移；不再把“当前偏移”套用到未来所有时刻。规则缓存 5 分钟，
//! 系统时区变化后下次刷新生效。Unix 下按给定时刻调用 `date -d @<秒> +%z` 并缓存。

// Windows 时区规则解析仅在 Windows 目标或测试中参与调用；Unix 生产构建由系统偏移实现。
#![cfg_attr(unix, allow(dead_code))]

use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalParts {
    pub year: i32,
    pub month: u32,
    pub day: u32,
    pub hour: u32,
    pub minute: u32,
}

#[derive(Debug, Clone)]
struct TransitionRule {
    month: u32,
    week: i64,
    day: u32,
    day_of_week: i32,
    hour: u32,
    minute: u32,
    second: u32,
    fixed_date: bool,
}

#[derive(Debug, Clone)]
struct AdjustmentRule {
    start_year: i32,
    end_year: i32,
    base_delta_minutes: i32,
    daylight_delta_minutes: i32,
    start: TransitionRule,
    end: TransitionRule,
}

#[derive(Debug, Clone)]
pub(crate) struct TimezoneRules {
    base_offset_minutes: i32,
    rules: Vec<AdjustmentRule>,
}

impl TimezoneRules {
    fn fixed(offset_minutes: i32) -> Self {
        Self {
            base_offset_minutes: offset_minutes,
            rules: Vec::new(),
        }
    }

    fn matching_rule(&self, year: i32) -> Option<&AdjustmentRule> {
        self.rules
            .iter()
            .filter(|rule| year >= rule.start_year && year <= rule.end_year)
            .max_by_key(|rule| rule.start_year)
    }

    fn offset_components(&self, year: i32) -> (i32, i32, Option<&AdjustmentRule>) {
        let Some(rule) = self.matching_rule(year) else {
            return (self.base_offset_minutes, self.base_offset_minutes, None);
        };
        let standard = self.base_offset_minutes + rule.base_delta_minutes;
        let daylight = standard + rule.daylight_delta_minutes;
        (standard, daylight, Some(rule))
    }

    pub(crate) fn offset_at(&self, epoch_ms: i64) -> i32 {
        if self.rules.is_empty() {
            return self.base_offset_minutes;
        }
        let rough_year = local_parts_with_offset(epoch_ms, self.base_offset_minutes).year;
        let (standard, daylight, Some(rule)) = self.offset_components(rough_year) else {
            return self.base_offset_minutes;
        };
        if rule.daylight_delta_minutes == 0 {
            return standard;
        }
        let Some(start_utc) = transition_utc_ms(rule.start.clone(), rough_year, standard) else {
            return standard;
        };
        let Some(end_utc) = transition_utc_ms(rule.end.clone(), rough_year, daylight) else {
            return standard;
        };
        let is_daylight = if start_utc < end_utc {
            epoch_ms >= start_utc && epoch_ms < end_utc
        } else {
            epoch_ms >= start_utc || epoch_ms < end_utc
        };
        if is_daylight {
            daylight
        } else {
            standard
        }
    }

    #[cfg(test)]
    pub(crate) fn local_parts(&self, epoch_ms: i64) -> LocalParts {
        local_parts_with_offset(epoch_ms, self.offset_at(epoch_ms))
    }

    #[cfg(test)]
    fn local_minute_key(&self, epoch_ms: i64) -> String {
        let parts = self.local_parts(epoch_ms);
        format!(
            "{:04}-{:02}-{:02} {:02}:{:02}",
            parts.year, parts.month, parts.day, parts.hour, parts.minute
        )
    }

    #[cfg(test)]
    fn local_to_epoch_ms(&self, parts: LocalParts, is_dst_hint: Option<bool>) -> Option<i64> {
        local_to_epoch_with(parts, is_dst_hint, |epoch_ms| self.offset_at(epoch_ms))
    }

    fn fingerprint(&self) -> String {
        format!("base={};rules={:?}", self.base_offset_minutes, self.rules)
    }
}

fn parse_hms_seconds(text: &str) -> (u32, u32, u32) {
    let mut pieces = text.split(':');
    let hour = pieces.next().and_then(|part| part.parse().ok()).unwrap_or(0);
    let minute = pieces.next().and_then(|part| part.parse().ok()).unwrap_or(0);
    let second = pieces.next().and_then(|part| part.parse().ok()).unwrap_or(0);
    (hour, minute, second)
}

fn parse_transition(value: &Value) -> Option<TransitionRule> {
    let (hour, minute, second) = parse_hms_seconds(
        value
            .get("time")
            .and_then(Value::as_str)
            .unwrap_or("00:00:00"),
    );
    Some(TransitionRule {
        month: value.get("month")?.as_u64()? as u32,
        week: value.get("week")?.as_i64().unwrap_or(1),
        day: value.get("day")?.as_u64()? as u32,
        day_of_week: value.get("day_of_week")?.as_i64().unwrap_or(0) as i32,
        hour,
        minute,
        second,
        fixed_date: value
            .get("fixed_date")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

fn parse_rules_json(raw: &str) -> Option<TimezoneRules> {
    let value: Value = serde_json::from_str(raw.trim()).ok()?;
    let base_offset_minutes = value.get("base_offset_minutes")?.as_i64()? as i32;
    let rules_value = value.get("rules");
    let raw_items: Vec<Value> = match rules_value {
        Some(Value::Array(items)) => items.clone(),
        Some(Value::Object(_)) => vec![rules_value.cloned()?],
        _ => Vec::new(),
    };
    let mut rules = Vec::new();
    for item in raw_items {
        let Some(start) = item.get("start").and_then(parse_transition) else {
            continue;
        };
        let Some(end) = item.get("end").and_then(parse_transition) else {
            continue;
        };
        rules.push(AdjustmentRule {
            start_year: item.get("start_year")?.as_i64()? as i32,
            end_year: item.get("end_year")?.as_i64()? as i32,
            base_delta_minutes: item
                .get("base_delta_minutes")
                .and_then(Value::as_i64)
                .unwrap_or(0) as i32,
            daylight_delta_minutes: item
                .get("daylight_delta_minutes")
                .and_then(Value::as_i64)
                .unwrap_or(0) as i32,
            start,
            end,
        });
    }
    Some(TimezoneRules {
        base_offset_minutes,
        rules,
    })
}

#[cfg(windows)]
fn query_windows_rules(timezone_id: Option<&str>) -> Option<TimezoneRules> {
    const SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
$id = $env:AETHER_TZ_QUERY_ID
$tz = if ([string]::IsNullOrWhiteSpace($id)) { [TimeZoneInfo]::Local } else { [TimeZoneInfo]::FindSystemTimeZoneById($id) }
$rules = @()
foreach ($r in $tz.GetAdjustmentRules()) {
  $s = $r.DaylightTransitionStart
  $e = $r.DaylightTransitionEnd
  $rules += [pscustomobject]@{
    start_year = $r.DateStart.Year
    end_year = $r.DateEnd.Year
    base_delta_minutes = [int]$r.BaseUtcOffsetDelta.TotalMinutes
    daylight_delta_minutes = [int]$r.DaylightDelta.TotalMinutes
    start = [pscustomobject]@{
      month = [int]$s.Month
      week = [int]$s.Week
      day = [int]$s.Day
      day_of_week = [int]$s.DayOfWeek
      time = $s.TimeOfDay.ToString('HH:mm:ss')
      fixed_date = [bool]$s.IsFixedDateRule
    }
    end = [pscustomobject]@{
      month = [int]$e.Month
      week = [int]$e.Week
      day = [int]$e.Day
      day_of_week = [int]$e.DayOfWeek
      time = $e.TimeOfDay.ToString('HH:mm:ss')
      fixed_date = [bool]$e.IsFixedDateRule
    }
  }
}
[pscustomobject]@{
  base_offset_minutes = [int]$tz.BaseUtcOffset.TotalMinutes
  rules = $rules
} | ConvertTo-Json -Compress -Depth 6
"#;
    let mut command = Command::new("powershell");
    command.args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT]);
    if let Some(id) = timezone_id {
        command.env("AETHER_TZ_QUERY_ID", id);
    } else {
        command.env_remove("AETHER_TZ_QUERY_ID");
    }
    let output = command.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    parse_rules_json(&text)
}

#[cfg(windows)]
fn offset_from_system_now() -> i32 {
    let output = Command::new("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "[int][DateTimeOffset]::Now.Offset.TotalMinutes",
        ])
        .output();
    if let Ok(output) = output {
        if output.status.success() {
            if let Ok(text) = String::from_utf8(output.stdout) {
                if let Ok(value) = text.trim().parse::<i32>() {
                    return value;
                }
            }
        }
    }
    0
}

#[cfg(unix)]
fn offset_from_system_at(epoch_seconds: i64) -> i32 {
    let spec = format!("@{epoch_seconds}");
    let output = Command::new("date")
        .args(["-d", spec.as_str(), "+%z"])
        .output();
    if let Ok(output) = output {
        if output.status.success() {
            if let Ok(text) = String::from_utf8(output.stdout) {
                let trimmed = text.trim();
                if trimmed.len() == 5 {
                    let sign = if trimmed.starts_with('-') { -1 } else { 1 };
                    let hours: i32 = trimmed[1..3].parse().unwrap_or(0);
                    let minutes: i32 = trimmed[3..5].parse().unwrap_or(0);
                    return sign * (hours * 60 + minutes);
                }
            }
        }
    }
    0
}

#[cfg(not(any(windows, unix)))]
fn offset_from_system_now() -> i32 {
    0
}

#[cfg(windows)]
fn load_system_rules() -> TimezoneRules {
    query_windows_rules(None).unwrap_or_else(|| TimezoneRules::fixed(offset_from_system_now()))
}

#[cfg(unix)]
fn load_system_rules() -> TimezoneRules {
    TimezoneRules::fixed(offset_from_system_at(current_ms() / 1000))
}

#[cfg(not(any(windows, unix)))]
fn load_system_rules() -> TimezoneRules {
    TimezoneRules::fixed(0)
}

fn system_rules() -> TimezoneRules {
    static CACHE: OnceLock<Mutex<Option<(TimezoneRules, i64)>>> = OnceLock::new();
    let now = current_ms();
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    let mut guard = match cache.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if let Some((rules, loaded_at)) = guard.as_ref() {
        if now.saturating_sub(*loaded_at) < 5 * 60 * 1000 {
            return rules.clone();
        }
    }
    let rules = load_system_rules();
    *guard = Some((rules.clone(), now));
    rules
}

#[cfg(unix)]
pub fn local_offset_at(epoch_ms: i64) -> i32 {
    offset_for_unix_at(epoch_ms)
}

#[cfg(not(unix))]
pub fn local_offset_at(epoch_ms: i64) -> i32 {
    system_rules().offset_at(epoch_ms)
}

pub fn local_offset_minutes() -> i32 {
    local_offset_at(current_ms())
}

/// 当前系统时区规则指纹：用于发现“同一 cron 但时区已变化”并重算未来触发计划。
pub fn local_timezone_key() -> String {
    #[cfg(unix)]
    {
        let now = current_ms();
        let mut offsets = Vec::new();
        let initial = local_parts_with_offset(now, offset_for_unix_at(now));
        for month_offset in 0..=13i32 {
            let (year, month) = {
                let total = initial.month as i32 - 1 + month_offset;
                (initial.year + total.div_euclid(12), total.rem_euclid(12) + 1)
            };
            let days = days_from_civil(year, month as u32, 1);
            let epoch = days
                .saturating_mul(86_400_000)
                .saturating_add(12 * 3_600_000);
            offsets.push(offset_for_unix_at(epoch).to_string());
        }
        format!("unix:{}", offsets.join(","))
    }
    #[cfg(not(unix))]
    {
        system_rules().fingerprint()
    }
}

fn current_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

pub(crate) fn current_epoch_ms() -> i64 {
    current_ms()
}

/// Howard Hinnant civil_from_days。
fn civil_from_days(days: i64) -> (i32, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = (y + if m <= 2 { 1 } else { 0 }) as i32;
    (year, m as u32, d as u32)
}

/// Howard Hinnant days_from_civil。
fn days_from_civil(year: i32, month: u32, day: u32) -> i64 {
    let y = i64::from(year) - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = i64::from(month);
    let d = i64::from(day);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
pub(crate) fn days_from_civil_for_test(year: i32, month: u32, day: u32) -> i64 {
    days_from_civil(year, month, day)
}

fn is_leap_year(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 30,
    }
}

pub(crate) fn weekday(year: i32, month: u32, day: u32) -> u32 {
    const TABLE: [u32; 12] = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
    let mut y = year;
    if month < 3 {
        y -= 1;
    }
    let m = (month as usize).clamp(1, 12);
    let value = y + y / 4 - y / 100 + y / 400 + TABLE[m - 1] as i32 + day as i32;
    value.rem_euclid(7) as u32
}

fn transition_day(year: i32, transition: &TransitionRule) -> u32 {
    let month = transition.month.clamp(1, 12);
    let last_day = days_in_month(year, month);
    if transition.fixed_date {
        return transition.day.clamp(1, last_day);
    }
    let first_weekday = weekday(year, month, 1);
    let target = transition.day_of_week.rem_euclid(7) as u32;
    let offset = (target + 7 - first_weekday) % 7;
    let week = transition.week.max(1) as u32;
    let mut day = 1 + offset + week.saturating_sub(1) * 7;
    while day > last_day {
        if day <= 7 {
            break;
        }
        day -= 7;
    }
    day.clamp(1, last_day)
}

fn transition_utc_ms(transition: TransitionRule, year: i32, offset_minutes: i32) -> Option<i64> {
    let month = transition.month.clamp(1, 12);
    let day = transition_day(year, &transition);
    let days = days_from_civil(year, month, day);
    let seconds = days
        .checked_mul(86_400)?
        .checked_add(i64::from(transition.hour) * 3600)?
        .checked_add(i64::from(transition.minute) * 60)?
        .checked_add(i64::from(transition.second))?;
    seconds
        .checked_mul(1000)?
        .checked_sub(i64::from(offset_minutes) * 60_000)
}

pub fn local_parts_with_offset(epoch_ms: i64, offset_minutes: i32) -> LocalParts {
    let shifted = epoch_ms.saturating_add(i64::from(offset_minutes) * 60_000);
    let total_minutes = shifted.div_euclid(60_000);
    let days = total_minutes.div_euclid(1440);
    let minute_of_day = total_minutes.rem_euclid(1440);
    let (year, month, day) = civil_from_days(days);
    LocalParts {
        year,
        month,
        day,
        hour: (minute_of_day / 60) as u32,
        minute: (minute_of_day % 60) as u32,
    }
}

pub fn local_parts(epoch_ms: i64) -> Option<LocalParts> {
    Some(local_parts_with_offset(epoch_ms, local_offset_at(epoch_ms)))
}

pub fn local_to_epoch_ms(parts: LocalParts, is_dst_hint: Option<bool>) -> Option<i64> {
    #[cfg(unix)]
    {
        local_to_epoch_with(parts, is_dst_hint, local_offset_at)
    }
    #[cfg(not(unix))]
    {
        let rules = system_rules();
        local_to_epoch_with(parts, is_dst_hint, |epoch_ms| rules.offset_at(epoch_ms))
    }
}

fn local_to_epoch_with(
    parts: LocalParts,
    is_dst_hint: Option<bool>,
    offset_at: impl Fn(i64) -> i32,
) -> Option<i64> {
    if !(1..=12).contains(&parts.month)
        || !(1..=31).contains(&parts.day)
        || parts.hour > 23
        || parts.minute > 59
    {
        return None;
    }
    let days = days_from_civil(parts.year, parts.month, parts.day);
    let wall_ms = days
        .checked_mul(86_400_000)?
        .checked_add(i64::from(parts.hour) * 3_600_000 + i64::from(parts.minute) * 60_000)?;
    let start = wall_ms.checked_sub(14 * 3_600_000)?;
    let end = wall_ms.checked_add(12 * 3_600_000)?;
    let mut candidates: Vec<(i64, i32)> = Vec::new();
    let mut cursor = start;
    while cursor <= end {
        let offset = offset_at(cursor);
        if local_parts_with_offset(cursor, offset) == parts
            && candidates
                .last()
                .is_none_or(|(previous, _)| *previous != cursor)
        {
            candidates.push((cursor, offset));
        }
        cursor = cursor.saturating_add(60_000);
    }
    match is_dst_hint {
        Some(true) => candidates
            .into_iter()
            .max_by_key(|(_, offset)| *offset)
            .map(|(epoch, _)| epoch),
        Some(false) => candidates
            .into_iter()
            .min_by_key(|(_, offset)| *offset)
            .map(|(epoch, _)| epoch),
        None => candidates.into_iter().map(|(epoch, _)| epoch).min(),
    }
}

/// 本地日期时间的稳定去重键，用于夏令时回拨时同一本地分钟只触发一次。
pub fn local_minute_key(epoch_ms: i64) -> Option<String> {
    let parts = local_parts(epoch_ms)?;
    Some(format!(
        "{:04}-{:02}-{:02} {:02}:{:02}",
        parts.year, parts.month, parts.day, parts.hour, parts.minute
    ))
}

#[cfg(unix)]
fn offset_for_unix_at(epoch_ms: i64) -> i32 {
    use std::collections::HashMap;

    static CACHE: OnceLock<Mutex<HashMap<i64, i32>>> = OnceLock::new();
    let hour_key = epoch_ms.div_euclid(3_600_000);
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(offset) = guard.get(&hour_key) {
            return *offset;
        }
    }
    let offset = offset_from_system_at(epoch_ms.div_euclid(1000));
    if let Ok(mut guard) = cache.lock() {
        if guard.len() > 4096 {
            guard.clear();
        }
        guard.insert(hour_key, offset);
    }
    offset
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utc_ms(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> i64 {
        let days = days_from_civil(year, month, day);
        days * 86_400_000
            + i64::from(hour) * 3_600_000
            + i64::from(minute) * 60_000
    }

    fn eastern_rules() -> TimezoneRules {
        let start = TransitionRule {
            month: 3,
            week: 2,
            day: 1,
            day_of_week: 0,
            hour: 2,
            minute: 0,
            second: 0,
            fixed_date: false,
        };
        let end = TransitionRule {
            month: 11,
            week: 1,
            day: 1,
            day_of_week: 0,
            hour: 2,
            minute: 0,
            second: 0,
            fixed_date: false,
        };
        TimezoneRules {
            base_offset_minutes: -300,
            rules: vec![AdjustmentRule {
                start_year: 2007,
                end_year: 9999,
                base_delta_minutes: 0,
                daylight_delta_minutes: 60,
                start,
                end,
            }],
        }
    }

    #[test]
    fn round_trips_local_minute() {
        let now = 1_800_000_000_000i64;
        let parts = local_parts(now).expect("local parts");
        let back = local_to_epoch_ms(parts, None).expect("epoch");
        let diff = (back - now).abs();
        assert!(diff < 60_000, "round trip diff too large: {diff}");
    }

    #[test]
    fn dst_rules_skip_nonexistent_and_dedupe_repeated_local_minute() {
        let rules = eastern_rules();
        // 2026-03-08 02:00 EST -> 03:00 EDT（07:00 UTC）
        let before_spring = utc_ms(2026, 3, 8, 6, 59);
        let after_spring = utc_ms(2026, 3, 8, 7, 0);
        assert_eq!(rules.offset_at(before_spring), -300);
        assert_eq!(rules.offset_at(after_spring), -240);
        // 不存在的本地 02:30 无法换来有效本地时间
        assert!(rules
            .local_to_epoch_ms(
                LocalParts {
                    year: 2026,
                    month: 3,
                    day: 8,
                    hour: 2,
                    minute: 30,
                },
                None,
            )
            .is_none());

        // 2026-11-01 01:30 本地时间出现两次；本地分钟键相同
        let first = utc_ms(2026, 11, 1, 5, 30);
        let second = utc_ms(2026, 11, 1, 6, 30);
        assert_eq!(rules.offset_at(first), -240);
        assert_eq!(rules.offset_at(second), -300);
        assert_eq!(rules.local_minute_key(first), rules.local_minute_key(second));
        let repeated_parts = LocalParts {
            year: 2026,
            month: 11,
            day: 1,
            hour: 1,
            minute: 30,
        };
        assert_eq!(
            rules.local_to_epoch_ms(repeated_parts, Some(true)),
            Some(first)
        );
        assert_eq!(
            rules.local_to_epoch_ms(repeated_parts, Some(false)),
            Some(second)
        );
        assert_eq!(rules.local_to_epoch_ms(repeated_parts, None), Some(first));
    }

    #[cfg(windows)]
    #[test]
    fn windows_real_eastern_timezone_rules_match_dst_transitions() {
        let Some(rules) = query_windows_rules(Some("Eastern Standard Time")) else {
            panic!("读取 Windows 真实时区规则失败");
        };
        assert_eq!(rules.offset_at(utc_ms(2026, 3, 8, 6, 59)), -300);
        assert_eq!(rules.offset_at(utc_ms(2026, 3, 8, 7, 0)), -240);
        assert_eq!(rules.offset_at(utc_ms(2026, 11, 1, 5, 59)), -240);
        assert_eq!(rules.offset_at(utc_ms(2026, 11, 1, 6, 0)), -300);
    }
}
