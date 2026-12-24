// Cache-aware policy is pure and independently testable.
import type { Settings } from './engine-v1.ts'
export type Cache={isWarm:boolean;expiresAt?:number;ttl:'5m'|'1h'}
// The absolute target never creeps forward when rechecked by a firing timer.
export function idleTarget(cache:Cache|undefined,now:number,cfg:Settings):number|undefined {
  if(!cfg.idleCompaction||!cache?.isWarm||!Number.isFinite(cache.expiresAt)||cache.expiresAt!<=now)return undefined
  const margin=cache.ttl==='5m'?cfg.idleMarginShortMs:cfg.idleMarginLongMs
  return cache.expiresAt!-margin
}

export function idleDeadline(cache:Cache|undefined,now:number,cfg:Settings):number|undefined {
  const target=idleTarget(cache,now,cfg)
  return target===undefined?undefined:Math.max(now+100,target)
}
