//! The tray icon (the menu bar on macOS) and its menu.
//!
//! The menu is native, but what it says comes from the web layer, which knows
//! the person's language, what they may use, their inbox count and the running
//! timer; it reports them with the `set_tray_state` command. Items that act on
//! the app bring the window up and go out as `ordi://menu`, the same event the
//! macOS menu bar uses, so the web layer has one place that acts on commands.
//!
//! Every change to the menu happens in `render`, on the main thread: native
//! menus live there, and a lock held on another thread while it waits for the
//! main one would deadlock.

use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_autostart::ManagerExt;

/// How often the elapsed time and the login item are read again while nobody
/// touches the icon. Pointing at it refreshes them too, except on Linux, which
/// reports no tray events.
const REFRESH_EVERY: Duration = Duration::from_secs(10);

const ICON_ID: &str = "main";

const APP_NAME: &str = "ordi";

/// The optional items go in right after "New task".
const OPTIONAL_ITEMS_AT: usize = 3;

/// What the web layer reports. The default is the state before it loads and
/// when nobody is signed in: nothing optional is offered.
#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TrayState {
    locale: String,
    signed_in: bool,
    /// The person may use the assistant and it is on for the workspace.
    assistant: bool,
    /// What waits in the inbox.
    inbox: u32,
    /// When the running timer started, in Unix milliseconds on this computer's clock.
    timer_started_at: Option<u64>,
}

/// What the icon shows, kept so that it is touched only when that changes.
struct Drawn {
    /// Windows and Linux: the picture is the one with the coloured dot.
    waiting: bool,
    /// macOS: the number beside the picture.
    title: String,
    tooltip: String,
}

pub struct Tray {
    state: Mutex<TrayState>,
    /// A check started from the menu is still going.
    checking: Mutex<bool>,
    /// Which optional items are in the menu now: the assistant, the timer.
    shown: Mutex<(bool, bool)>,
    /// What the icon says now.
    drawn: Mutex<Drawn>,
    menu: Menu<Wry>,
    open: MenuItem<Wry>,
    new_task: MenuItem<Wry>,
    assistant: MenuItem<Wry>,
    stop_timer: MenuItem<Wry>,
    inbox: MenuItem<Wry>,
    my_tasks: MenuItem<Wry>,
    update: MenuItem<Wry>,
    autostart: CheckMenuItem<Wry>,
    settings: MenuItem<Wry>,
    quit: MenuItem<Wry>,
}

struct Labels {
    open: &'static str,
    new_task: &'static str,
    assistant: &'static str,
    stop_timer: &'static str,
    inbox: &'static str,
    my_tasks: &'static str,
    check: &'static str,
    checking: &'static str,
    install: &'static str,
    autostart: &'static str,
    settings: &'static str,
    quit: &'static str,
    latest_title: &'static str,
    latest_body: &'static str,
    ready_title: &'static str,
    ready_body: &'static str,
    failed_title: &'static str,
    failed_body: &'static str,
    install_failed: &'static str,
}

const EN: Labels = Labels {
    open: "Open ordi",
    new_task: "New task",
    assistant: "Ask the assistant",
    stop_timer: "Stop timer",
    inbox: "Inbox",
    my_tasks: "My tasks",
    check: "Check for updates",
    checking: "Checking for updates…",
    install: "Install update {version}",
    autostart: "Start at login",
    settings: "Settings…",
    quit: "Quit ordi",
    latest_title: "ordi is up to date",
    latest_body: "Version {version} is the latest.",
    ready_title: "Update {version} is ready",
    ready_body: "Install it from the ordi tray menu.",
    failed_title: "Could not check for updates",
    failed_body: "Check your connection and try again.",
    install_failed: "Could not install the update",
};

const UK: Labels = Labels {
    open: "Відкрити ordi",
    new_task: "Нова задача",
    assistant: "Запитати асистента",
    stop_timer: "Зупинити таймер",
    inbox: "Вхідні",
    my_tasks: "Мої задачі",
    check: "Перевірити оновлення",
    checking: "Перевірка оновлень…",
    install: "Встановити оновлення {version}",
    autostart: "Запускати під час входу в систему",
    settings: "Налаштування…",
    quit: "Завершити ordi",
    latest_title: "У вас найновіша версія ordi",
    latest_body: "Встановлено версію {version}.",
    ready_title: "Оновлення {version} готове",
    ready_body: "Встановіть його з меню ordi в треї.",
    failed_title: "Не вдалося перевірити оновлення",
    failed_body: "Перевірте з’єднання і спробуйте ще раз.",
    install_failed: "Не вдалося встановити оновлення",
};

fn labels(app: &AppHandle) -> &'static Labels {
    let uk = app.try_state::<Tray>().is_some_and(|t| t.state.lock().is_ok_and(|s| s.locale == "uk"));
    if uk { &UK } else { &EN }
}

/// Hours and minutes: the menu is glanced at, and seconds would redraw it all
/// the time.
fn elapsed(started_at_ms: u64, now_ms: u64) -> String {
    let minutes = now_ms.saturating_sub(started_at_ms) / 60_000;
    format!("{}:{:02}", minutes / 60, minutes % 60)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// The icon is always the ordi mark, the open ring with its dot, so the app can
/// be told apart in the bar. What waits in the Inbox is said beside it.
///
/// macOS tints a template image to suit the menu bar and writes the number next
/// to it (`title`), so it has one picture. The other platforms show the picture
/// as it is and have no number to rely on: theirs carries its own background,
/// and its dot takes the mark's colour while something waits.
fn image(waiting: bool) -> Image<'static> {
    if cfg!(target_os = "macos") {
        tauri::include_image!("icons/tray-template.png")
    } else if waiting {
        tauri::include_image!("icons/tray-waiting.png")
    } else {
        tauri::include_image!("icons/tray.png")
    }
}

/// The number beside the icon in the macOS menu bar: nothing while the Inbox is
/// empty, and no wider than "99+".
fn title(inbox: u32) -> String {
    match inbox {
        0 => String::new(),
        1..=99 => inbox.to_string(),
        _ => "99+".into(),
    }
}

/// What pointing at the icon says: the app, and how many wait in the Inbox. The
/// number follows the word, so no language needs a plural form.
fn tooltip(l: &Labels, inbox: u32) -> String {
    if inbox == 0 {
        APP_NAME.into()
    } else {
        format!("{APP_NAME} · {}: {inbox}", l.inbox)
    }
}

/// Build the icon and its menu. Called once, from `setup`.
pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let item = |id: &str, text: &str| MenuItem::with_id(app, id, text, true, None::<&str>);
    let tray = Tray {
        state: Mutex::default(),
        checking: Mutex::default(),
        shown: Mutex::default(),
        // What the builder below sets: nothing waits, in any language.
        drawn: Mutex::new(Drawn { waiting: false, title: title(0), tooltip: tooltip(&EN, 0) }),
        menu: Menu::new(app)?,
        open: item("tray-open", EN.open)?,
        new_task: item("tray-new-task", EN.new_task)?,
        assistant: item("tray-assistant", EN.assistant)?,
        stop_timer: item("tray-stop-timer", EN.stop_timer)?,
        inbox: item("tray-inbox", EN.inbox)?,
        my_tasks: item("tray-my-tasks", EN.my_tasks)?,
        update: item("tray-update", EN.check)?,
        autostart: CheckMenuItem::with_id(app, "tray-autostart", EN.autostart, true, false, None::<&str>)?,
        settings: item("tray-preferences", EN.settings)?,
        quit: item("tray-quit", EN.quit)?,
    };
    let line = || PredefinedMenuItem::separator(app);
    tray.menu.append_items(&[
        &tray.open,
        &line()?,
        &tray.new_task,
        &line()?,
        &tray.inbox,
        &tray.my_tasks,
        &line()?,
        &tray.update,
        &tray.autostart,
        &tray.settings,
        &line()?,
        &tray.quit,
    ])?;

    TrayIconBuilder::with_id(ICON_ID)
        .icon(image(false))
        .icon_as_template(true)
        .tooltip(tooltip(&EN, 0))
        .menu(&tray.menu)
        // Windows: a left click opens the app and a right click the menu.
        // macOS opens the menu on any click, and so does Linux by itself.
        .show_menu_on_left_click(cfg!(not(windows)))
        .on_tray_icon_event(|tray, event| match event {
            #[cfg(windows)]
            TrayIconEvent::Click {
                button: tauri::tray::MouseButton::Left,
                button_state: tauri::tray::MouseButtonState::Up,
                ..
            } => crate::show_main_window(tray.app_handle()),
            TrayIconEvent::Enter { .. } | TrayIconEvent::Click { .. } => render(tray.app_handle()),
            _ => {}
        })
        .build(app)?;

    app.manage(tray);
    render(app);

    let handle = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(REFRESH_EVERY);
        refresh(&handle);
    });
    Ok(())
}

/// Bring the menu up to date, from any thread.
pub fn refresh(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || render(&handle));
}

/// Main thread only. Touches just the items that changed, so a menu that is
/// open does not flicker.
fn render(app: &AppHandle) {
    let Some(tray) = app.try_state::<Tray>() else { return };
    let Ok(state) = tray.state.lock().map(|s| s.clone()) else { return };
    let checking = tray.checking.lock().is_ok_and(|c| *c);
    let l = labels(app);

    let set = |item: &MenuItem<Wry>, text: &str| {
        if item.text().is_ok_and(|now| now != text) {
            let _ = item.set_text(text);
        }
    };
    set(&tray.open, l.open);
    set(&tray.new_task, l.new_task);
    set(&tray.assistant, l.assistant);
    if let Some(started) = state.timer_started_at {
        set(&tray.stop_timer, &format!("{} · {}", l.stop_timer, elapsed(started, now_ms())));
    }
    if state.inbox > 0 {
        set(&tray.inbox, &format!("{} ({})", l.inbox, state.inbox));
    } else {
        set(&tray.inbox, l.inbox);
    }
    set(&tray.my_tasks, l.my_tasks);
    match crate::pending_version(app) {
        Some(version) => set(&tray.update, &l.install.replace("{version}", &version)),
        None => set(&tray.update, if checking { l.checking } else { l.check }),
    }
    let _ = tray.update.set_enabled(!checking);
    if tray.autostart.text().is_ok_and(|now| now != l.autostart) {
        let _ = tray.autostart.set_text(l.autostart);
    }
    let _ = tray.autostart.set_checked(app.autolaunch().is_enabled().unwrap_or(false));
    set(&tray.settings, l.settings);
    set(&tray.quit, l.quit);

    if let (Ok(mut drawn), Some(icon)) = (tray.drawn.lock(), app.tray_by_id(ICON_ID)) {
        let waiting = state.inbox > 0;
        if cfg!(target_os = "macos") {
            // The picture stays; the number goes beside it. An empty title
            // takes the number away: the tray ignores `None` on macOS.
            let title = title(state.inbox);
            if drawn.title != title && icon.set_title(Some(&title)).is_ok() {
                drawn.title = title;
            }
        } else if drawn.waiting != waiting && icon.set_icon(Some(image(waiting))).is_ok() {
            drawn.waiting = waiting;
        }
        // Linux shows no tooltip; setting one there does nothing.
        let tooltip = tooltip(l, state.inbox);
        if drawn.tooltip != tooltip && icon.set_tooltip(Some(&tooltip)).is_ok() {
            drawn.tooltip = tooltip;
        }
    }

    let Ok(mut shown) = tray.shown.lock() else { return };
    let wanted = (state.assistant, state.timer_started_at.is_some());
    let place = |item: &MenuItem<Wry>, was: bool, is: bool, at: usize| {
        if is && !was {
            let _ = tray.menu.insert(item, at);
        } else if was && !is {
            let _ = tray.menu.remove(item);
        }
    };
    place(&tray.assistant, shown.0, wanted.0, OPTIONAL_ITEMS_AT);
    place(&tray.stop_timer, shown.1, wanted.1, OPTIONAL_ITEMS_AT + usize::from(wanted.0));
    *shown = wanted;
}

/// The web layer reports the language, the counts and the timer.
#[tauri::command]
pub fn set_tray_state(app: AppHandle, state: TrayState) {
    let Some(tray) = app.try_state::<Tray>() else { return };
    if let Ok(mut current) = tray.state.lock() {
        *current = state;
    }
    refresh(&app);
}

/// Act on a click in the tray menu. Returns false for an id from another menu.
pub fn on_menu_event(app: &AppHandle, id: &str) -> bool {
    let Some(command) = id.strip_prefix("tray-") else { return false };
    match command {
        "open" => crate::show_main_window(app),
        // The one command that needs no window: the web layer stops the timer
        // where it is and asks for the window only when that fails.
        "stop-timer" => crate::send_menu_command(app, command),
        "update" => update(app),
        "autostart" => {
            let login = app.autolaunch();
            let _ = if login.is_enabled().unwrap_or(false) { login.disable() } else { login.enable() };
            // The click has already flipped the checkmark; put back what is true.
            render(app);
        }
        "quit" => app.exit(0),
        _ => {
            crate::show_main_window(app);
            crate::send_menu_command(app, command);
        }
    }
    true
}

/// "Check for updates", or "Install update" once a build is downloaded.
fn update(app: &AppHandle) {
    if crate::pending_version(app).is_some() {
        crate::show_main_window(app);
        if signed_in(app) {
            // The app shows what changed and asks before it restarts.
            crate::send_menu_command(app, "update");
        } else if crate::install_update(app.clone()).is_err() {
            // Nobody is signed in, so there is no work to lose and no dialog.
            let l = labels(app);
            notify(app, l.install_failed, "");
            refresh(app);
        }
        return;
    }
    set_checking(app, true);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = crate::check_and_download(app.clone()).await;
        set_checking(&app, false);
        let l = labels(&app);
        match result.strip_prefix("ready:") {
            Some(v) => notify(&app, &l.ready_title.replace("{version}", v), l.ready_body),
            None if result == "none" => {
                let version = app.package_info().version.to_string();
                notify(&app, l.latest_title, &l.latest_body.replace("{version}", &version));
            }
            None => notify(&app, l.failed_title, l.failed_body),
        }
    });
}

fn set_checking(app: &AppHandle, on: bool) {
    if let Ok(mut checking) = app.state::<Tray>().checking.lock() {
        *checking = on;
    }
    refresh(app);
}

/// The menu closes on the click, so the answer arrives as a notification.
fn notify(app: &AppHandle, title: &str, body: &str) {
    crate::notify(app.clone(), title.into(), body.into());
}

/// Whether the page is there to say something: it reports to the tray once a
/// person is signed in.
pub fn signed_in(app: &AppHandle) -> bool {
    app.try_state::<Tray>().is_some_and(|t| t.state.lock().is_ok_and(|s| s.signed_in))
}

/// Whether the person can reach the icon, and with it a hidden window.
pub fn available(app: &AppHandle) -> bool {
    app.tray_by_id(ICON_ID).is_some() && desktop_shows_trays()
}

#[cfg(not(target_os = "linux"))]
fn desktop_shows_trays() -> bool {
    true
}

/// Some Linux desktops, GNOME without an extension for one, have no tray, and
/// the icon is then created without an error and shown nowhere. A desktop that
/// has one says so on the session bus.
#[cfg(target_os = "linux")]
fn desktop_shows_trays() -> bool {
    use gtk::gio::{self, prelude::*};
    const WATCHER: &str = "org.kde.StatusNotifierWatcher";
    let Ok(bus) = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE) else { return false };
    bus.call_sync(
        Some(WATCHER),
        "/StatusNotifierWatcher",
        "org.freedesktop.DBus.Properties",
        "Get",
        Some(&(WATCHER, "IsStatusNotifierHostRegistered").to_variant()),
        None,
        gio::DBusCallFlags::NO_AUTO_START,
        500,
        gio::Cancellable::NONE,
    )
    .ok()
    .and_then(|reply| reply.child_value(0).as_variant())
    .and_then(|value| value.get::<bool>())
    .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::{elapsed, title, tooltip, EN, UK};

    #[test]
    fn elapsed_is_hours_and_minutes() {
        assert_eq!(elapsed(0, 59_999), "0:00");
        assert_eq!(elapsed(0, 42 * 60_000), "0:42");
        assert_eq!(elapsed(0, 125 * 60_000), "2:05");
        // The clock was set back while the timer ran.
        assert_eq!(elapsed(60_000, 0), "0:00");
    }

    #[test]
    fn title_is_the_number_waiting_and_nothing_for_an_empty_inbox() {
        assert_eq!(title(0), "");
        assert_eq!(title(1), "1");
        assert_eq!(title(99), "99");
        assert_eq!(title(100), "99+");
        assert_eq!(title(u32::MAX), "99+");
    }

    #[test]
    fn tooltip_names_the_app_and_what_waits_in_the_persons_language() {
        assert_eq!(tooltip(&EN, 0), "ordi");
        assert_eq!(tooltip(&UK, 0), "ordi");
        assert_eq!(tooltip(&EN, 3), "ordi · Inbox: 3");
        assert_eq!(tooltip(&UK, 3), "ordi · Вхідні: 3");
        // The whole number, unlike the title: there is room for it here.
        assert_eq!(tooltip(&UK, 250), "ordi · Вхідні: 250");
    }
}
