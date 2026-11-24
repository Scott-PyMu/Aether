//! 会话标题自动生成（新建会话未填标题时，首条用户消息到达后由核心生成）。
//!
//! 规则：取首条非空行 → 控制字符归一为空格 → 折叠空白 → UTF-8 安全截断 →
//! 发生截断时追加省略号。纯函数，无 I/O；IPC 层的 `session_rename` 仍可随时
//! 覆盖自动标题。

use crate::subagent::truncate_utf8;

/// 自动标题截断上限（字节）。
///
/// 120 字节约为 40 个中文字符或 120 个 ASCII 字符，低于 IPC 标题上限
/// （`MAX_TITLE_CHARS` = 256），适合侧栏/标签页展示。
pub const SESSION_TITLE_AUTO_MAX_BYTES: usize = 120;

// 编译期护栏：自动标题上限必须低于 IPC 标题上限（`MAX_TITLE_CHARS` = 256）。
const _: () = assert!(SESSION_TITLE_AUTO_MAX_BYTES < 256);

/// 从首条用户消息生成会话标题；空白/仅控制字符 → `None`。
pub fn auto_session_title(text: &str) -> Option<String> {
    let line = text.lines().map(str::trim).find(|line| !line.is_empty())?;
    let normalized: String = line
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let compact = normalized.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.is_empty() {
        return None;
    }
    let (truncated, cut) = truncate_utf8(&compact, SESSION_TITLE_AUTO_MAX_BYTES);
    let trimmed = truncated.trim_end();
    if trimmed.is_empty() {
        return None;
    }
    Some(if cut {
        format!("{trimmed}…")
    } else {
        trimmed.to_owned()
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use super::*;

    #[test]
    fn uses_first_non_empty_line_and_normalizes_whitespace() {
        assert_eq!(
            auto_session_title("\n\n  帮我修复登录 bug\t并补充测试  \n第二行"),
            Some("帮我修复登录 bug 并补充测试".to_owned())
        );
    }

    #[test]
    fn empty_or_control_only_text_has_no_title() {
        assert_eq!(auto_session_title(""), None);
        assert_eq!(auto_session_title("   \n\t\n"), None);
        assert_eq!(auto_session_title("\u{0000}\u{0001}"), None);
    }

    #[test]
    fn truncates_on_utf8_boundary_and_appends_ellipsis() {
        let long = "会话标题".repeat(40);
        let title = auto_session_title(&long).expect("标题");
        assert!(title.ends_with('…'));
        assert!(title.len() <= SESSION_TITLE_AUTO_MAX_BYTES + '…'.len_utf8());
        assert!(long.starts_with(title.trim_end_matches('…')));
    }
}
