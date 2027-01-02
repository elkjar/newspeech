// What the interface calls its output channels ("VIRTUAL 1"), from Core Audio:
// the names Audio MIDI Setup shows. cpal has no call for it.

use std::ffi::c_void;
use std::ptr;

use objc2::rc::Retained;
use objc2_foundation::NSString;

#[repr(C)]
struct Address {
  selector: u32,
  scope: u32,
  element: u32,
}

#[link(name = "CoreAudio", kind = "framework")]
extern "C" {
  fn AudioObjectGetPropertyDataSize(
    object: u32,
    address: *const Address,
    qualifier_size: u32,
    qualifier: *const c_void,
    size: *mut u32,
  ) -> i32;
  fn AudioObjectGetPropertyData(
    object: u32,
    address: *const Address,
    qualifier_size: u32,
    qualifier: *const c_void,
    size: *mut u32,
    data: *mut c_void,
  ) -> i32;
}

const SYSTEM: u32 = 1;
const DEVICES: u32 = u32::from_be_bytes(*b"dev#");
const NAME: u32 = u32::from_be_bytes(*b"lnam");
const CHANNEL_NAME: u32 = u32::from_be_bytes(*b"lchn");
const GLOBAL: u32 = u32::from_be_bytes(*b"glob");
const OUTPUT: u32 = u32::from_be_bytes(*b"outp");

fn string(object: u32, selector: u32, scope: u32, element: u32) -> Option<String> {
  let address = Address { selector, scope, element };
  let mut value: *mut NSString = ptr::null_mut();
  let mut size = std::mem::size_of_val(&value) as u32;
  let err = unsafe {
    AudioObjectGetPropertyData(object, &address, 0, ptr::null(), &mut size, (&raw mut value).cast())
  };
  if err != 0 {
    return None;
  }
  // A CFString the caller owns; NSString is toll-free bridged to it.
  unsafe { Retained::from_raw(value) }.map(|s| s.to_string())
}

fn devices() -> Vec<u32> {
  let address = Address { selector: DEVICES, scope: GLOBAL, element: 0 };
  let mut size = 0u32;
  if unsafe { AudioObjectGetPropertyDataSize(SYSTEM, &address, 0, ptr::null(), &mut size) } != 0 {
    return Vec::new();
  }
  let mut ids = vec![0u32; size as usize / 4];
  let err = unsafe {
    AudioObjectGetPropertyData(SYSTEM, &address, 0, ptr::null(), &mut size, ids.as_mut_ptr().cast())
  };
  if err != 0 {
    return Vec::new();
  }
  ids.truncate(size as usize / 4);
  ids
}

// One entry per channel, empty where the interface gives no name. Async: runs
// off the main thread, as Core Audio reads can be slow.
#[tauri::command]
pub async fn audio_output_channel_names(device_name: String, channels: u32) -> Vec<String> {
  names(&device_name, channels)
}

fn names(device_name: &str, channels: u32) -> Vec<String> {
  let Some(id) = devices()
    .into_iter()
    .find(|&id| string(id, NAME, GLOBAL, 0).as_deref() == Some(device_name))
  else {
    return Vec::new();
  };
  (1..=channels.min(256))
    .map(|ch| {
      let name = string(id, CHANNEL_NAME, OUTPUT, ch).unwrap_or_default().trim().to_string();
      // Some devices just number their channels.
      if name == ch.to_string() { String::new() } else { name }
    })
    .collect()
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn reads_every_device_without_failing() {
    for id in devices() {
      let name = string(id, NAME, GLOBAL, 0).expect("device name");
      let got = names(&name, 4);
      println!("channel names: {name}: {got:?}");
      assert_eq!(got.len(), 4);
    }
    assert!(names("no such device", 4).is_empty());
  }
}
