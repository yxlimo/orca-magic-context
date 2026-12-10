// The plugin's settings and their defaults, in one place so the worker and the tests agree on what
// an unset setting reads as. `contributes.settings` in orca-plugin.json declares the same keys.
export const SETTING_DEFAULTS = {
  statusBar: true,
  pollSeconds: 5,
  dbPath: ''
}

/**
 * Every declared setting. `orca.settings.get()` with no key answers them all, with a declared
 * setting reading as its default until the person changes it; a host without that call shape still
 * leaves the defaults in place.
 */
export async function readSettings(orca) {
  let read = {}
  try {
    const all = await orca.settings.get()
    if (all !== null && typeof all === 'object') {
      read = all
    }
  } catch {
    read = {}
  }
  const settings = {}
  for (const key of Object.keys(SETTING_DEFAULTS)) {
    settings[key] = read[key] ?? SETTING_DEFAULTS[key]
  }
  return settings
}
