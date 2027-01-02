// The screen stays on while the transport runs. Hardware controllers don't count
// as activity to macOS, so it would otherwise sleep the display in the middle of
// a set; on an Intel MacBook Pro that hung the display system and logged the user
// out (2027-01-01). macOS drops the assertion by itself if the app quits.

use std::ffi::c_void;
use std::sync::Mutex;

use objc2_foundation::NSString;

#[link(name = "IOKit", kind = "framework")]
extern "C" {
  // The strings are CFStringRef; NSString is toll-free bridged to it.
  fn IOPMAssertionCreateWithName(
    kind: *const c_void,
    level: u32,
    reason: *const c_void,
    id: *mut u32,
  ) -> i32;
  fn IOPMAssertionRelease(id: u32) -> i32;
}

const LEVEL_ON: u32 = 255;

static HELD: Mutex<Option<u32>> = Mutex::new(None);

#[tauri::command]
pub fn keep_screen_awake(on: bool) -> Result<(), String> {
  let mut held = HELD.lock().map_err(|e| e.to_string())?;
  if on && held.is_none() {
    let kind = NSString::from_str("PreventUserIdleDisplaySleep");
    let reason = NSString::from_str("Sequence is playing");
    let mut id = 0u32;
    let err = unsafe {
      IOPMAssertionCreateWithName(
        &*kind as *const NSString as *const c_void,
        LEVEL_ON,
        &*reason as *const NSString as *const c_void,
        &mut id,
      )
    };
    if err != 0 {
      return Err(format!("IOPMAssertionCreateWithName: {err:#x}"));
    }
    *held = Some(id);
  } else if !on {
    if let Some(id) = held.take() {
      unsafe { IOPMAssertionRelease(id) };
    }
  }
  Ok(())
}
