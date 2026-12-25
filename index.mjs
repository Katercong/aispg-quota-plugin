export const name = 'aispg-quota-widget'
export const inject = ['webServer']
export { DEFAULT_POLL_MS, DEFAULT_QUOTAS, SITE_URL } from './lib/common.js'
import {apply as install} from './lib/host.js'
export function apply(ctx,config){install(ctx,config)}
export default {name,inject,apply}
