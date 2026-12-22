import type { Tier, TierConfig } from '../lib/tiers'

// Fields that apiKeyAuth (api/middleware/auth.ts) sets on every request.
declare global {
  namespace Express {
    interface Request {
      apiKeyId?: string
      tier?: Tier
      tierConfig?: TierConfig
    }
  }
}
