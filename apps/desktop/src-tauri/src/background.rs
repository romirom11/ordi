//! Closing the window keeps ordi running in the tray: notifications, the
//! quick-add shortcut, the Inbox dot and the timer stay with the person.
//!
//! Only the window's own close is caught. Quitting (the tray menu, ⌘Q, the
//! system shutting down, an update) never goes through it, so nothing here can
//! hold any of those up.

use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize};

/// The argument "Start at login" adds: open in the tray, without the window.
pub const HIDDEN_ARG: &str = "--hidden";

/// Kept by the shell in the app's config folder, not by the web layer: a close
/// must be answered at once, also before the page loads or with nobody signed in.
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct Saved {
    quit_on_close: bool,
    /// The person has been told that closing leaves ordi in the tray.
    told: bool,
    /// The next start follows an update the person asked for. It inherits the
    /// arguments of this one, so without this a login start would stay hidden.
    show_next_start: bool,
}

#[derive(Default)]
pub struct Background {
    saved: Mutex<Saved>,
    /// Where the window was when it was hidden (see `hide`).
    position: Mutex<Option<PhysicalPosition<i32>>>,
}

fn file(app: &AppHandle) -> Option<PathBuf> {
    Some(app.path().app_config_dir().ok()?.join("desktop.json"))
}

fn saved(app: &AppHandle) -> Saved {
    app.state::<Background>().saved.lock().map(|s| s.clone()).unwrap_or_default()
}

fn change(app: &AppHandle, edit: impl FnOnce(&mut Saved)) {
    let background = app.state::<Background>();
    let Ok(mut saved) = background.saved.lock() else { return };
    edit(&mut saved);
    if let (Some(path), Ok(text)) = (file(app), serde_json::to_string_pretty(&*saved)) {
        let _ = path.parent().map(std::fs::create_dir_all);
        let _ = std::fs::write(path, text);
    }
}

/// Read what was saved and show the window, unless this is a start at login.
/// Called once from `setup`, after the tray is created.
pub fn start(app: &AppHandle) {
    let read = file(app)
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str::<Saved>(&text).ok())
        .unwrap_or_default();
    let shown_after_update = read.show_next_start;
    if let Ok(mut saved) = app.state::<Background>().saved.lock() {
        *saved = read;
    }
    if shown_after_update {
        change(app, |s| s.show_next_start = false);
    }
    let at_login = std::env::args().any(|arg| arg == HIDDEN_ARG);
    if at_login && !shown_after_update && crate::tray::available(app) {
        #[cfg(target_os = "macos")]
        start_hidden(app);
    } else {
        crate::show_main_window(app);
    }
}

/// The window is about to close. True when it was hidden instead.
pub fn close(app: &AppHandle) -> bool {
    // Without a tray icon there would be no way back to a hidden window.
    if saved(app).quit_on_close || !crate::tray::available(app) {
        return false;
    }
    // The first time the app says in its own window what closing does now and
    // hides it on the answer. A notification would not do: the first one an app
    // sends is swapped by macOS for a question about notifications. Marked as
    // told before the answer, so closing again always hides, whatever the page does.
    if !saved(app).told && crate::tray::signed_in(app) {
        change(app, |s| s.told = true);
        crate::show_main_window(app);
        crate::send_menu_command(app, "first-close");
        return true;
    }
    // Closed again with that message still open: it must not wait for the
    // person's return, and dismissing it then must not hide the window again.
    crate::send_menu_command(app, "window-hidden");
    hide(app);
    true
}

fn hide(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else { return };
    // Hiding the app, as ⌘H does, rather than the window: the Dock, ⌘Tab and a
    // clicked notification then bring the window back by themselves, and the
    // app the person used before gets the keyboard.
    #[cfg(target_os = "macos")]
    {
        if window.is_fullscreen().unwrap_or(false) {
            leave_full_screen_and_hide(app, window);
            return;
        }
        let _ = app.hide();
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Some Linux window managers place a window anew each time it appears.
        if let Ok(mut position) = app.state::<Background>().position.lock() {
            *position = window.outer_position().ok();
        }
        let _ = window.hide();
    }
}

/// Leave the app as a close does: hidden, with its window in place, so that
/// macOS shows the window whenever it shows the app. The window was never on
/// screen, and `window.show()` would bring the app back with it.
#[cfg(target_os = "macos")]
fn start_hidden(app: &AppHandle) {
    use objc2::{msg_send, runtime::AnyObject};
    let _ = app.hide();
    if let Some(Ok(window)) = app.get_webview_window("main").map(|w| w.ns_window()) {
        let window = window as *mut AnyObject;
        let sender: *mut AnyObject = std::ptr::null_mut();
        // SAFETY: a live NSWindow, and `setup` runs on the main thread.
        unsafe {
            let _: () = msg_send![window, orderBack: sender];
        }
    }
}

/// macOS does not hide an app from its full-screen space, so the window leaves
/// it first, and that takes an animation.
#[cfg(target_os = "macos")]
fn leave_full_screen_and_hide(app: &AppHandle, window: tauri::WebviewWindow) {
    use std::time::Duration;
    let _ = window.set_fullscreen(false);
    let app = app.clone();
    std::thread::spawn(move || {
        for _ in 0..30 {
            std::thread::sleep(Duration::from_millis(100));
            if !window.is_fullscreen().unwrap_or(false) {
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(700));
        let _ = app.hide();
    });
}

/// Put the window back where it was hidden. Nothing to do on macOS.
pub fn restore_position(app: &AppHandle, window: &tauri::WebviewWindow) {
    let position = app.state::<Background>().position.lock().ok().and_then(|mut p| p.take());
    if let Some(position) = position {
        if window.is_maximized().unwrap_or(false) {
            return;
        }
        // The monitor it was on may have been unplugged in the meantime.
        let width = window.outer_size().map_or(0, |size| size.width as i32);
        let monitors: Vec<_> =
            window.available_monitors().unwrap_or_default().iter().map(|m| (*m.position(), *m.size())).collect();
        let _ = if on_a_monitor(position, width, &monitors) { window.set_position(position) } else { window.center() };
    }
}

/// Whether enough of the window's top edge is on a monitor to see and drag it.
fn on_a_monitor(
    position: PhysicalPosition<i32>,
    width: i32,
    monitors: &[(PhysicalPosition<i32>, PhysicalSize<u32>)],
) -> bool {
    const ENOUGH: i32 = 80;
    monitors.iter().any(|(at, size)| {
        position.x + width >= at.x + ENOUGH
            && position.x + ENOUGH <= at.x + size.width as i32
            && position.y + ENOUGH >= at.y
            && position.y + ENOUGH <= at.y + size.height as i32
    })
}

/// An update the person asked for is about to restart the app, or failed to.
pub fn show_after_restart(app: &AppHandle, show: bool) {
    change(app, |s| s.show_next_start = show);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseBehaviour {
    quit_on_close: bool,
    /// False where there is no tray: closing always quits there.
    can_stay: bool,
}

#[tauri::command]
pub fn close_behaviour(app: AppHandle) -> CloseBehaviour {
    CloseBehaviour { quit_on_close: saved(&app).quit_on_close, can_stay: crate::tray::available(&app) }
}

/// The answer to the first close: ordi stays in the tray.
#[tauri::command]
pub fn hide_window(app: AppHandle) {
    hide(&app);
}

/// The other answer: closing quits, from this time on.
#[tauri::command]
pub fn quit_on_close_now(app: AppHandle) {
    change(&app, |s| s.quit_on_close = true);
    app.exit(0);
}

#[tauri::command]
pub fn set_quit_on_close(app: AppHandle, quit: bool) {
    change(&app, |s| s.quit_on_close = quit);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_on_an_unplugged_monitor_is_not_reachable() {
        let laptop = (PhysicalPosition::new(0, 0), PhysicalSize::new(1920, 1080));
        let left = (PhysicalPosition::new(-2560, 0), PhysicalSize::new(2560, 1440));
        let at = |x, y, monitors: &[_]| on_a_monitor(PhysicalPosition::new(x, y), 1280, monitors);
        assert!(at(140, 110, &[laptop]));
        assert!(at(-2000, 300, &[laptop, left]));
        assert!(!at(-2000, 300, &[laptop]));
        assert!(!at(1900, 300, &[laptop]));
        assert!(!at(140, 1200, &[laptop]));
        // A maximised or snapped window sits a few pixels past the edge.
        assert!(at(-8, -8, &[laptop]));
    }
}
