export const REFERRAL_TIERS = [
  { minReferrals: 15, months: 2, label: "2 Months Genius" },
  { minReferrals: 50, months: 3, label: "3 Months Genius" },
  { minReferrals: 100, months: 6, label: "6 Months Genius" },
  { minReferrals: 500, months: -1, label: "Forever Genius" },
]

export function getEligibleTier(verifiedReferrals: number) {
  let eligibleTier = null

  for (const tier of REFERRAL_TIERS) {
    if (verifiedReferrals >= tier.minReferrals) {
      eligibleTier = tier
    }
  }

  return eligibleTier
}
