use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc,
    },
    thread,
    time::Duration,
};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow, WindowEvent};

#[derive(Clone, Copy, Deserialize, Serialize)]
pub(crate) struct Point {
    pub(crate) x: i32,
    pub(crate) y: i32,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct Layout {
    pub(crate) pill: Option<Point>,
    pub(crate) bubble_muted: bool,
    pub(crate) auto_hide: bool,
}

#[derive(Clone, Copy)]
struct Area {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    scale: f64,
}

pub(crate) fn save_layout(path: &Path, layout: &Layout) {
    let Some(parent) = path.parent() else {
        return;
    };
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let temporary = path.with_extension(format!(
        "{}.{}.tmp",
        std::process::id(),
        SEQUENCE.fetch_add(1, Ordering::Relaxed)
    ));
    let result = (|| -> Result<(), Box<dyn std::error::Error>> {
        fs::create_dir_all(parent)?;
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        let result = (|| -> Result<(), Box<dyn std::error::Error>> {
            file.write_all(&serde_json::to_vec(layout)?)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temporary, path)?;
            Ok(())
        })();
        if result.is_err() {
            if let Err(error) = fs::remove_file(&temporary) {
                if cfg!(debug_assertions) {
                    eprintln!("清理桌面布局临时文件失败：{error}");
                }
            }
        }
        result
    })();
    if let Err(error) = result {
        if cfg!(debug_assertions) {
            eprintln!("保存桌面布局失败：{error}");
        }
    }
}

pub(crate) fn watch_position(
    pill: &WebviewWindow,
    on_settled: impl Fn(&AppHandle, &WebviewWindow, Option<Point>) + Send + Sync + 'static,
) {
    let (tx, rx) = mpsc::sync_channel(1);
    let app = pill.app_handle().clone();
    let label = pill.label().to_string();
    let on_settled = Arc::new(on_settled);
    thread::spawn(move || {
        while rx.recv().is_ok() {
            while rx.recv_timeout(Duration::from_millis(180)).is_ok() {}
            let owner = app.clone();
            let label = label.clone();
            let on_settled = Arc::clone(&on_settled);
            let _ = app.run_on_main_thread(move || {
                let Some(pill) = owner.get_webview_window(&label) else {
                    return;
                };
                let Ok(actual) = pill.outer_position() else {
                    return;
                };
                let position = place_pill(
                    &pill,
                    Some(Point {
                        x: actual.x,
                        y: actual.y,
                    }),
                );
                on_settled(&owner, &pill, position);
            });
        }
    });
    pill.on_window_event(move |event| {
        if matches!(
            event,
            WindowEvent::Moved(_) | WindowEvent::ScaleFactorChanged { .. }
        ) {
            let _ = tx.try_send(());
        }
    });
}

fn nearest_area(window: &WebviewWindow, at: Option<Point>) -> Option<Area> {
    let monitor = if let Some(at) = at {
        window
            .available_monitors()
            .ok()?
            .into_iter()
            .min_by_key(|monitor| {
                let rect = monitor.work_area();
                let dx = distance(at.x, rect.position.x, rect.size.width);
                let dy = distance(at.y, rect.position.y, rect.size.height);
                i128::from(dx) * i128::from(dx) + i128::from(dy) * i128::from(dy)
            })?
    } else {
        window.primary_monitor().ok()??
    };
    let rect = monitor.work_area();
    Some(Area {
        x: rect.position.x,
        y: rect.position.y,
        width: rect.size.width,
        height: rect.size.height,
        scale: monitor.scale_factor(),
    })
}

fn distance(value: i32, min: i32, length: u32) -> i64 {
    let start = i64::from(min);
    let value = i64::from(value);
    (value - value.clamp(start, start + i64::from(length))).abs()
}

fn clamp_position(candidate: Point, area: Area, size: PhysicalSize<u32>) -> Point {
    let bound = |value: i32, min: i32, extent: u32, used: u32| {
        let limit = (i64::from(min) + i64::from(extent.saturating_sub(used)))
            .min(i64::from(i32::MAX)) as i32;
        value.clamp(min, limit)
    };
    Point {
        x: bound(candidate.x, area.x, area.width, size.width),
        y: bound(candidate.y, area.y, area.height, size.height),
    }
}

pub(crate) fn place_pill(window: &WebviewWindow, preferred: Option<Point>) -> Option<Point> {
    let area = nearest_area(window, preferred)?;
    let size = window.outer_size().ok()?;
    let anchor = preferred.unwrap_or(Point {
        x: area
            .x
            .saturating_add(area.width.saturating_sub(size.width + 20) as i32),
        y: area
            .y
            .saturating_add(area.height.saturating_sub(size.height + 20) as i32),
    });
    let point = clamp_position(anchor, area, size);
    if !window
        .outer_position()
        .is_ok_and(|actual| actual.x == point.x && actual.y == point.y)
    {
        let _ = window.set_position(PhysicalPosition::new(point.x, point.y));
    }
    Some(point)
}

pub(crate) fn place_near(window: &WebviewWindow, pill: &WebviewWindow, logical: (u32, u32)) {
    let Ok(anchor) = pill.outer_position() else {
        return;
    };
    let Ok(pill_size) = pill.outer_size() else {
        return;
    };
    let at = Point {
        x: anchor.x,
        y: anchor.y,
    };
    let Some(area) = nearest_area(pill, Some(at)) else {
        return;
    };
    let px = |value| (f64::from(value) * area.scale).round() as u32;
    let size = PhysicalSize::new(
        px(logical.0).min(area.width),
        px(logical.1).min(area.height),
    );
    let _ = window.set_size(size);
    let gap = px(8) as i32;
    let right_aligned = anchor
        .x
        .saturating_add(pill_size.width as i32)
        .saturating_sub(size.width as i32);
    let above_y = anchor
        .y
        .saturating_sub(size.height as i32)
        .saturating_sub(gap);
    let right_x = anchor
        .x
        .saturating_add(pill_size.width as i32)
        .saturating_add(gap);
    let left_x = anchor
        .x
        .saturating_sub(size.width as i32)
        .saturating_sub(gap);
    let bottom_y = anchor
        .y
        .saturating_add(pill_size.height as i32)
        .saturating_add(gap);
    let point = if above_y >= area.y {
        Point {
            x: right_aligned,
            y: above_y,
        }
    } else if i64::from(right_x) + i64::from(size.width)
        <= i64::from(area.x) + i64::from(area.width)
    {
        Point {
            x: right_x,
            y: at.y,
        }
    } else if left_x >= area.x {
        Point { x: left_x, y: at.y }
    } else {
        Point {
            x: right_aligned,
            y: bottom_y,
        }
    };
    let point = clamp_position(point, area, size);
    let _ = window.set_position(PhysicalPosition::new(point.x, point.y));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distance_and_clamp_respect_monitor_bounds() {
        assert_eq!(distance(50, 0, 100), 0);
        assert_eq!(distance(-10, 0, 100), 10);
        assert_eq!(distance(130, 0, 100), 30);

        let area = Area {
            x: 1920,
            y: 0,
            width: 1920,
            height: 1080,
            scale: 1.0,
        };
        let clamped = clamp_position(
            Point { x: 1800, y: 2000 },
            area,
            PhysicalSize::new(116, 48),
        );
        assert_eq!(clamped.x, 1920);
        assert_eq!(clamped.y, 1080 - 48);
    }

    #[test]
    fn save_layout_persists_json_atomically() {
        let dir = std::env::temp_dir().join(format!(
            "write-layout-test-{}",
            std::process::id()
        ));
        let path = dir.join("desktop-layout.json");
        let layout = Layout {
            pill: Some(Point { x: 42, y: 84 }),
            bubble_muted: true,
            auto_hide: true,
        };
        save_layout(&path, &layout);
        let parsed: Layout =
            serde_json::from_slice(&fs::read(&path).expect("layout file written")).expect("valid json");
        assert_eq!(parsed.pill.map(|point| (point.x, point.y)), Some((42, 84)));
        assert!(parsed.bubble_muted);
        assert!(parsed.auto_hide);
        let _ = fs::remove_dir_all(&dir);
    }
}
