export function noteSuppressed(label, error) {
  if (process.env.DSH_KEY_LIMITS_DEBUG !== '1') return
  process.stderr.write('[dsh-key-limits] ' + label + ': ' + String(error?.message || error) + '\n')
}
