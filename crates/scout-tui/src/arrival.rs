//! The start screen: the mark, one sentence about what is going on, the few
//! sessions that matter, and the keys to go in or to leave. It answers "does
//! anything need me?" at a glance, so `q` can send you on your way.
use crate::{
    app::{calm_group, plain, truncate, Agent, App},
    theme::*,
};
use ratatui::style::Color;
use ratatui::{
    layout::Rect,
    style::{Modifier, Style},
    text::{Line, Span},
    widgets::Paragraph,
    Frame,
};
use unicode_width::UnicodeWidthStr;

/// The Scout mark, rasterised from the app's hexagon (a ring around a solid
/// core) in half blocks, so its pixels are square. Each row pairs the glyphs
/// with a mask: `r` is the ring, `c` the core, which carries the runtime light.
pub const MARK: &[(&str, &str)] = &[
    ("       ▄▄       ", "       rr       "),
    ("   ▄▄██▀▀██▄▄   ", "   rrrrrrrrrr   "),
    ("▄▄██▀▀    ▀▀██▄▄", "rrrrrr    rrrrrr"),
    ("██   ▄████▄   ██", "rr   cccccc   rr"),
    ("██  ████████  ██", "rr  cccccccc  rr"),
    ("██  ████████  ██", "rr  cccccccc  rr"),
    ("██   ▀████▀   ██", "rr   cccccc   rr"),
    ("▀▀██▄▄    ▄▄██▀▀", "rrrrrr    rrrrrr"),
    ("   ▀▀██▄▄██▀▀   ", "   rrrrrrrrrr   "),
    ("       ▀▀       ", "       rr       "),
];

/// The same mark for shorter terminals.
pub const MARK_SMALL: &[(&str, &str)] = &[
    ("     ▄▄▄     ", "     rrr     "),
    ("  ▄▄█▀▀▀█▄▄  ", "  rrrrrrrrr  "),
    ("▄█▀  ▄█▄  ▀█▄", "rrr  ccc  rrr"),
    ("██ ███████ ██", "rr ccccccc rr"),
    ("██ ███████ ██", "rr ccccccc rr"),
    ("▀█▄  ▀█▀  ▄█▀", "rrr  ccc  rrr"),
    ("  ▀▀█▄▄▄█▀▀  ", "  rrrrrrrrr  "),
    ("     ▀▀▀     ", "     rrr     "),
];

/// Seconds for the crest to cross the mark, as on the web mark.
pub const SWEEP: f32 = 1.3;
/// Seconds between crests, as on the native resting band. The first one
/// crosses as the screen opens.
pub const PERIOD: f32 = 9.0;
/// A short beat before the first crest, so it lands after the screen settles.
const LEAD: f32 = 0.25;

/// Where the crest is, from 0 (left edge) to 1 (right edge), or `None`
/// between sweeps. The crest starts and ends off the mark so it enters and
/// leaves rather than appearing.
pub fn crest(elapsed: std::time::Duration) -> Option<f32> {
    let t = elapsed.as_secs_f32() - LEAD;
    if t < 0.0 {
        return None;
    }
    let t = t % PERIOD;
    (t < SWEEP).then(|| -0.25 + 1.5 * (t / SWEEP))
}

/// Whether a crest is crossing, so the loop knows to keep drawing.
pub fn sweeping(elapsed: std::time::Duration) -> bool {
    crest(elapsed).is_some()
}

fn lerp(a: Color, b: Color, t: f32) -> Color {
    match (a, b) {
        (Color::Rgb(ar, ag, ab), Color::Rgb(br, bg, bb)) => {
            let m = |x: u8, y: u8| (x as f32 + (y as f32 - x as f32) * t).round() as u8;
            Color::Rgb(m(ar, br), m(ag, bg), m(ab, bb))
        }
        _ => {
            if t > 0.5 {
                b
            } else {
                a
            }
        }
    }
}

/// The hottest the core gets as the crest passes: ember toward white.
const EMBER_HOT: Color = Color::Rgb(255, 214, 168);

/// One mark row, ring in smoke and core in the light's colour, lifted where
/// the crest is passing. Text and shape never change; only colour does.
fn mark_row(glyphs: &str, mask: &str, core: Color, crest: Option<f32>) -> Line<'static> {
    let width = glyphs.chars().count().max(1) as f32;
    let spans = glyphs
        .chars()
        .zip(mask.chars())
        .enumerate()
        .map(|(i, (g, k))| {
            let lift = crest.map_or(0.0, |c| {
                let x = (i as f32 + 0.5) / width;
                (-((x - c) / 0.16).powi(2)).exp()
            });
            let color = match k {
                'c' if core == EMBER => lerp(EMBER, EMBER_HOT, lift * 0.8),
                'c' => core,
                _ => lerp(SMOKE, BONE, lift),
            };
            span(g.to_string(), color)
        })
        .collect::<Vec<_>>();
    Line::from(spans)
}

const SPIN: [char; 10] = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

fn span(text: impl Into<String>, color: ratatui::style::Color) -> Span<'static> {
    Span::styled(text.into(), Style::default().fg(color))
}

fn centred(line: Line<'static>, width: usize) -> Line<'static> {
    let pad = width.saturating_sub(line.width()) / 2;
    let mut spans = vec![Span::raw(" ".repeat(pad))];
    spans.extend(line.spans);
    Line::from(spans)
}

fn count(n: usize, one: &str, many: &str) -> String {
    let word = match n {
        1 => "One",
        2 => "Two",
        3 => "Three",
        4 => "Four",
        5 => "Five",
        _ => "",
    };
    if word.is_empty() {
        format!("{n} {many}")
    } else if n == 1 {
        format!("{word} {one}")
    } else {
        format!("{word} {many}")
    }
}

/// The one sentence under the mark.
pub fn summary(app: &App, agents: &[Agent]) -> (String, ratatui::style::Color) {
    if app.error.is_some() {
        return ("The runtime isn't answering.".into(), BONE);
    }
    if app.last_fetch.is_none() && app.events.is_empty() {
        return ("Checking in with the runtime…".into(), ASH);
    }
    let waiting = agents.iter().filter(|a| calm_group(a) == 1).count();
    let live = agents.iter().filter(|a| calm_group(a) == 0).count();
    match (live, waiting) {
        (0, 0) if agents.is_empty() => ("No agent sessions yet.".into(), BONE),
        (0, 0) => ("All quiet. Nothing needs you.".into(), BONE),
        (l, 0) => (
            format!(
                "{} {}. Nothing needs you.",
                count(l, "agent", "agents"),
                if l == 1 { "is working" } else { "are working" }
            ),
            BONE,
        ),
        (0, w) => (
            format!("{} waiting on you.", count(w, "request is", "requests are")),
            SIGNAL,
        ),
        (l, w) => (
            format!(
                "{} working. {} waiting on you.",
                count(l, "agent", "agents"),
                count(w, "request is", "requests are")
            ),
            SIGNAL,
        ),
    }
}

/// Requests first, then live work: at most three.
pub fn brief(agents: &[Agent]) -> Vec<Agent> {
    let mut picks: Vec<Agent> = agents
        .iter()
        .filter(|a| calm_group(a) == 1)
        .cloned()
        .collect();
    picks.extend(agents.iter().filter(|a| calm_group(a) == 0).cloned());
    picks.truncate(3);
    picks
}

pub fn draw_arrival(frame: &mut Frame, app: &App, area: Rect) {
    let agents = app.agents();
    let picks = brief(&agents);
    let ticks = app.animation_start.elapsed().as_millis();
    let col = (area.width as usize).saturating_sub(4).min(72);
    let x = area.x + (area.width.saturating_sub(col as u16)) / 2;

    let (state, core) = if app.error.is_some() {
        ("runtime not reachable", FAULT)
    } else if app.last_fetch.is_none() && app.events.is_empty() {
        ("connecting", ASH)
    } else {
        ("connected", EMBER)
    };

    let mut lines: Vec<Line> = Vec::new();
    let mark = if area.height >= 30 {
        Some(MARK)
    } else if area.height >= 22 {
        Some(MARK_SMALL)
    } else {
        None
    };
    if let Some(mark) = mark {
        for (glyphs, mask) in mark {
            lines.push(centred(
                mark_row(glyphs, mask, core, crest(app.arrival_elapsed)),
                col,
            ));
        }
        lines.push(Line::default());
    }
    lines.push(centred(
        Line::from(Span::styled(
            "S C O U T",
            Style::default().fg(BONE).add_modifier(Modifier::BOLD),
        )),
        col,
    ));
    let host = agents.first().map(|a| a.host.clone());
    let mut place = Vec::new();
    if let Some(host) = host {
        place.push(span(format!("{host} · "), ASH));
    }
    place.push(span(state, if core == FAULT { FAULT } else { ASH }));
    lines.push(centred(Line::from(place), col));
    lines.push(Line::default());
    lines.push(Line::default());

    let (said, said_color) = summary(app, &agents);
    lines.push(centred(Line::from(span(said, said_color)), col));
    lines.push(Line::default());

    if app.error.is_some() {
        lines.push(centred(
            Line::from(vec![
                span("To see why, in another terminal:  ", ASH),
                span("scout doctor", SMOKE),
            ]),
            col,
        ));
    } else if agents.is_empty() && app.last_fetch.is_some() {
        lines.push(centred(
            Line::from(vec![
                span("Try  ", ASH),
                span("scout ask \"…\"", SMOKE),
                span("  or  ", ASH),
                span("scout -p \"…\"", SMOKE),
            ]),
            col,
        ));
    } else {
        let title_w = col.saturating_sub(24).min(44);
        for (i, a) in picks.iter().enumerate() {
            let request = calm_group(a) == 1;
            let (glyph, color) = if request {
                ("◆".to_string(), SIGNAL)
            } else {
                (
                    SPIN[((ticks / 90 + i as u128 * 3) % 10) as usize].to_string(),
                    EMBER,
                )
            };
            let what = if request {
                a.ask
                    .as_deref()
                    .map(plain)
                    .unwrap_or_else(|| app.session_title(&a.id))
            } else {
                app.session_title(&a.id)
            };
            let what = truncate(&what, title_w);
            let who = truncate(&a.harness, 12);
            let used = 2 + 13 + what.width() + 6;
            lines.push(Line::from(vec![
                span(format!("{glyph} "), color),
                span(format!("{who:<12} "), SMOKE),
                span(what, if request { SIGNAL } else { BONE }),
                span(" ".repeat(col.saturating_sub(used)), ASH),
                span(format!("{:>6}", a.age), if request { SIGNAL } else { ASH }),
            ]));
        }
    }

    // Keys: go in, ask, or be on your way.
    let first_is_request = picks.first().is_some_and(|a| calm_group(a) == 1);
    let mut keys: Vec<(&str, &str)> = Vec::new();
    if !picks.is_empty() {
        keys.push(("⏎", if first_is_request { "answer" } else { "open" }));
    }
    keys.push(("s", "sessions"));
    if !picks.is_empty() {
        keys.push(("a", "ask"));
    }
    keys.push(("q", "done"));
    let key_line = Line::from(
        keys.iter()
            .enumerate()
            .flat_map(|(i, (k, what))| {
                [
                    span(format!("{k} "), SMOKE),
                    span(
                        format!("{what}{}", if i + 1 < keys.len() { "    " } else { "" }),
                        ASH,
                    ),
                ]
            })
            .collect::<Vec<_>>(),
    );

    let body_h = lines.len() as u16 + 3;
    let top = area.y + area.height.saturating_sub(body_h) / 2;
    let h = (lines.len() as u16).min(area.height.saturating_sub(2));
    frame.render_widget(Paragraph::new(lines), Rect::new(x, top, col as u16, h));
    let ky = (top + h + 2).min(area.bottom().saturating_sub(1));
    frame.render_widget(
        Paragraph::new(centred(key_line, col)),
        Rect::new(x, ky, col as u16, 1),
    );
}

#[cfg(test)]
mod tests {
    use crate::{
        app::{App, Take},
        feed::TailEvent,
    };
    use ratatui::{backend::TestBackend, Terminal};

    fn now_ms() -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
    }

    fn said(app: &mut App, session: &str, kind: &str, text: &str) {
        app.ingest_event(TailEvent {
            id: format!("e-{session}-{text}"),
            ts: now_ms(),
            source: "claude".into(),
            session_id: session.into(),
            kind: kind.into(),
            summary: text.into(),
            project: Some("openscout".into()),
            cwd: None,
            raw: None,
        });
    }

    fn render(app: &mut App, w: u16, h: u16) -> String {
        app.arrival = true;
        let mut terminal = Terminal::new(TestBackend::new(w, h)).unwrap();
        terminal.draw(|f| crate::draw::draw(f, app)).unwrap();
        let buf = terminal.backend().buffer();
        (0..h)
            .map(|y| (0..w).map(|x| buf[(x, y)].symbol()).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn opens_on_the_mark_and_one_sentence() {
        let mut app = App::new(Take::Now);
        let text = render(&mut app, 110, 32);
        assert!(text.contains("████████"), "the large mark:\n{text}");
        assert!(text.contains("S C O U T"), "{text}");
        assert!(text.contains("Checking in with the runtime…"), "{text}");
        assert!(text.contains("q done"), "{text}");
        assert!(
            !text.contains("Working"),
            "the list waits behind s:\n{text}"
        );

        let text = render(&mut app, 80, 24);
        assert!(
            text.contains("███████") && !text.contains("████████"),
            "the small mark:\n{text}"
        );
        let text = render(&mut app, 80, 18);
        assert!(!text.contains("███████"), "no mark when short:\n{text}");
        assert!(text.contains("S C O U T"), "{text}");
    }

    #[test]
    fn says_whether_anything_needs_you() {
        let mut app = App::new(Take::Now);
        said(&mut app, "a", "assistant", "Working on the docs");
        let text = render(&mut app, 110, 32);
        assert!(text.contains("Nothing needs you."), "{text}");
        assert!(text.contains("⏎ open"), "{text}");

        said(&mut app, "b", "assistant", "Approval required: ship 0.7.3?");
        let text = render(&mut app, 110, 32);
        assert!(text.contains("waiting on you."), "{text}");
        assert!(text.contains("⏎ answer"), "{text}");
    }

    #[test]
    fn a_crest_crosses_the_mark_on_open_then_rests() {
        use std::time::Duration;
        let at = |s: f32| super::crest(Duration::from_secs_f32(s));
        assert_eq!(at(0.0), None, "a beat before the first crest");
        let early = at(0.4).unwrap();
        let late = at(1.2).unwrap();
        assert!(early < late, "it moves left to right");
        assert_eq!(at(2.0), None, "then the mark rests");
        assert!(
            at(super::PERIOD + 0.9).is_some(),
            "and the crest comes back"
        );

        let mut app = App::new(Take::Now);
        app.error = None;
        said(&mut app, "a", "assistant", "Working on the docs");
        app.arrival_elapsed = Duration::from_secs_f32(2.0);
        let rest = colours(&mut app);
        app.arrival_elapsed = Duration::from_secs_f32(0.9);
        let lit = colours(&mut app);
        assert_ne!(rest, lit, "the crest lifts the mark's colour");
        assert_eq!(
            render(&mut app, 110, 32),
            {
                app.arrival_elapsed = Duration::from_secs_f32(2.0);
                render(&mut app, 110, 32)
            },
            "but never its text"
        );
    }

    fn colours(app: &mut App) -> Vec<ratatui::style::Color> {
        app.arrival = true;
        let mut terminal = Terminal::new(TestBackend::new(110, 32)).unwrap();
        terminal.draw(|f| crate::draw::draw(f, app)).unwrap();
        let buf = terminal.backend().buffer();
        (0..12)
            .flat_map(|y| (0..110).map(move |x| (x, y)))
            .map(|(x, y)| buf[(x, y)].fg)
            .collect()
    }

    #[test]
    fn says_when_the_runtime_is_down() {
        let mut app = App::new(Take::Now);
        app.error = Some("connect: connection refused".into());
        let text = render(&mut app, 110, 32);
        assert!(text.contains("runtime not reachable"), "{text}");
        assert!(text.contains("scout doctor"), "{text}");
        assert!(!text.contains("a ask"), "{text}");
    }
}
