import { apply, createHostService } from './lib/host.js'

export const name = 'aispg-quota-widget'
export const inject = {
  webServer: { required: false },
  credentials: { required: false },
  configEditor: { required: false },
  connection: { required: false },
}
export { DEFAULT_POLL_MS, DEFAULT_QUOTAS, SITE_URL } from './lib/common.js'
export { apply, createHostService }

export default { name, inject, apply }