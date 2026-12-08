// edit.app: the rack editor (tools/rack) in a window, with native MIDI (midi.rs)
// and its files in Dropbox __RACK (rack.rs). The page itself is the same one the
// website serves; tools/rack/tauri.js switches it to these commands.

mod midi;
mod rack;

use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_updater::UpdaterExt;

// Releases ride a rolling "edit-latest" GitHub prerelease (Sequence owns
// releases/latest). Ask before installing. At launch a failed check stays quiet;
// setup's "check for updates" button (check_update) gets a line back to show.
async fn update_flow(app: &tauri::AppHandle) -> Result<String, String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(format!("up to date ({})", app.package_info().version));
    };
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .message(format!("edit {} is out (this is {}). Install it and restart?", update.version, update.current_version))
        .title("update")
        .buttons(MessageDialogButtons::OkCancelCustom("Install".into(), "Later".into()))
        .show(move |ok| {
            let _ = tx.send(ok);
        });
    let ok = tauri::async_runtime::spawn_blocking(move || rx.recv().unwrap_or(false)).await.unwrap_or(false);
    if !ok {
        return Ok(format!("{} available — install it from here or on the next launch", update.version));
    }
    update.download_and_install(|_, _| {}, || {}).await.map_err(|e| e.to_string())?;
    app.restart();
}

fn check_for_update(app: tauri::AppHandle) {
    if cfg!(debug_assertions) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let _ = update_flow(&app).await;
    });
}

#[tauri::command]
async fn check_update(app: tauri::AppHandle) -> Result<String, String> {
    if cfg!(debug_assertions) {
        return Err("updates only run in the released app".into());
    }
    update_flow(&app).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(midi::MidiRegistry::default())
        .invoke_handler(tauri::generate_handler![
            midi::midi_list_ports,
            midi::midi_subscribe_input,
            midi::midi_unsubscribe_input,
            midi::midi_send,
            rack::rack_root,
            rack::rack_pick_root,
            rack::rack_list_backups,
            rack::rack_save_backup,
            rack::rack_save_slot_backup,
            rack::rack_read_library,
            rack::rack_write_library,
            rack::rack_instrument_exists,
            rack::rack_save_instrument,
            check_update,
        ])
        .setup(|app| {
            check_for_update(app.handle().clone());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running edit");
}
