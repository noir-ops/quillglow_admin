import "server-only"

import Stripe from "stripe"

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  // @ts-expect-error Keep the deployed API version until the provider contract is migrated.
  apiVersion: "2024-12-18.acacia",
  typescript: true,
})
