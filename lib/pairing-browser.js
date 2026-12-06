// The linked device's fingerprint. Every session is linked as an ANDROID companion:
// since WhatsApp's November 2026 change, personal accounts only deliver view-once
// media to phone-class linked devices (Baileys issue #2930), and browser-class
// fingerprints (Chrome, Safari) no longer receive it.
//
// The stock Android preset is rejected by the pairing-code flow ("Couldn't link
// device"), so scripts/android-companion-patch.cjs makes Baileys send the values
// WhatsApp accepts in the pairing-code request (Chrome / "Chrome (Mac OS)") while
// still registering the device as ANDROID_PHONE. That patch must be applied before
// Baileys is imported; index.js does it at startup through patchBaileys().
export const PAIRING_BROWSER = Object.freeze(['13', 'Android', '']);

// Stored inside creds.json so the bot knows this session was linked as Android.
export const SESSION_BROWSER_TAG = 'android';

export function pairingBrowser(Browsers) {
  if (Browsers && typeof Browsers.android === 'function') {
    const preset = Browsers.android('13');
    if (Array.isArray(preset) && String(preset[1]).toLowerCase() === 'android') return preset;
  }
  return [...PAIRING_BROWSER];
}

// Which UserAgent the pairing site itself uses while linking.
// An ANDROID UserAgent makes WhatsApp treat the new device as a companion of ONE
// specific app (normal WhatsApp), so phones running WhatsApp Business refuse it with
// "Use the same app on both devices". The web (MACOS) UserAgent is accepted by both
// WhatsApp and WhatsApp Business, so the site registers AND finishes the handshake on
// that one identity. The device is still ANDROID_PHONE, so the bot keeps view-once.
// Set WA_ANDROID_UA=android on the site only to force the old Android UserAgent.
export const PAIRING_USER_AGENT_DEFAULT = 'macos';

export function applyPairingIdentityDefault(env = process.env) {
  const current = String(env.WA_ANDROID_UA || '').trim().toLowerCase();
  if (current !== 'android' && current !== 'macos') env.WA_ANDROID_UA = PAIRING_USER_AGENT_DEFAULT;
  return env.WA_ANDROID_UA;
}
