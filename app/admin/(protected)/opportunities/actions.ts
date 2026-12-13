"use server"

import { createAdminClient } from "@/lib/supabase/admin"
import { requireAdmin } from "@/lib/auth/require-admin"
import { revalidatePath } from "next/cache"

/** Comma-separated input -> trimmed array, or null if empty (means "no restriction"). */
function toArray(value: FormDataEntryValue | null): string[] | null {
  const str = (value as string | null)?.trim()
  if (!str) return null
  return str
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
}

function toNumber(value: FormDataEntryValue | null): number | null {
  const str = (value as string | null)?.trim()
  if (!str) return null
  const n = Number(str)
  return Number.isFinite(n) ? n : null
}

function toDate(value: FormDataEntryValue | null): string | null {
  const str = (value as string | null)?.trim()
  return str || null
}

function normalizeAny(value: string | null): string | null {
  return !value || value === "__any__" ? null : value
}

function buildPayload(formData: FormData) {
  return {
    title: formData.get("title") as string,
    slug: formData.get("slug") as string,
    provider: (formData.get("provider") as string) || null,
    opportunity_type: (formData.get("opportunity_type") as string) || "scholarship",
    description: (formData.get("description") as string) || null,
    url: (formData.get("url") as string) || null,
    award_amount: toNumber(formData.get("award_amount")),
    award_currency: (formData.get("award_currency") as string) || "USD",
    covers: toArray(formData.get("covers")),
    countries: toArray(formData.get("countries")),
    min_age: toNumber(formData.get("min_age")),
    max_age: toNumber(formData.get("max_age")),
    syllabi: toArray(formData.get("syllabi")),
    subjects: toArray(formData.get("subjects")),
    min_exam_readiness: toNumber(formData.get("min_exam_readiness")),
    // "__any__" is the form's sentinel for "no restriction" — must become a
    // real null, or eligibility filtering would only match students who
    // literally have education_level = '__any__', i.e. nobody.
    education_level: normalizeAny(formData.get("education_level") as string | null),
    gender: normalizeAny(formData.get("gender") as string | null),
    requires_essay: formData.get("requires_essay") === "true",
    requires_recommendation: formData.get("requires_recommendation") === "true",
    opens_at: toDate(formData.get("opens_at")),
    deadline: toDate(formData.get("deadline")),
    is_rolling: formData.get("is_rolling") === "true",
    status: (formData.get("status") as string) || "active",
  }
}

export async function createOpportunity(formData: FormData) {
  try {
    await requireAdmin()
    const supabase = createAdminClient()
    const payload = buildPayload(formData)

    if (!payload.title || !payload.slug) {
      return { success: false, error: "Title and slug are required" }
    }

    const { data, error } = await supabase.from("opportunities").insert(payload).select().single()
    if (error) throw error

    revalidatePath("/admin/opportunities")
    return { success: true, data }
  } catch (error) {
    console.error("Error creating opportunity:", error)
    const message = error instanceof Error ? error.message : "Failed to create opportunity"
    // Surface the real constraint violation (e.g. duplicate slug) rather than a generic message.
    return { success: false, error: message.includes("duplicate key") ? "That slug is already in use" : message }
  }
}

export async function updateOpportunity(id: string, formData: FormData) {
  try {
    await requireAdmin()
    const supabase = createAdminClient()
    const payload = buildPayload(formData)

    if (!payload.title || !payload.slug) {
      return { success: false, error: "Title and slug are required" }
    }

    const { data, error } = await supabase
      .from("opportunities")
      .update({ ...payload, updated_at: new Date().toISOString() })
      .eq("id", id)
      .select()
      .single()
    if (error) throw error

    revalidatePath("/admin/opportunities")
    return { success: true, data }
  } catch (error) {
    console.error("Error updating opportunity:", error)
    const message = error instanceof Error ? error.message : "Failed to update opportunity"
    return { success: false, error: message.includes("duplicate key") ? "That slug is already in use" : message }
  }
}

export async function deleteOpportunity(id: string) {
  await requireAdmin()
  try {
    if (await getApplicationCount(id) > 0)
      return { success: false, error: "This opportunity has application records. Close it to preserve learner history." }
    await requireAdmin()
    const supabase = createAdminClient()
    const { error } = await supabase.from("opportunities").delete().eq("id", id)
    if (error) throw error

    revalidatePath("/admin/opportunities")
    return { success: true }
  } catch (error) {
    console.error("Error deleting opportunity:", error)
    return { success: false, error: "Failed to delete opportunity" }
  }
}

export async function toggleOpportunityStatus(id: string, currentStatus: string) {
  try {
    await requireAdmin()
    const supabase = createAdminClient()
    const nextStatus = currentStatus === "active" ? "closed" : "active"

    const { error } = await supabase
      .from("opportunities")
      .update({ status: nextStatus, updated_at: new Date().toISOString() })
      .eq("id", id)
    if (error) throw error

    revalidatePath("/admin/opportunities")
    return { success: true }
  } catch (error) {
    console.error("Error toggling opportunity status:", error)
    return { success: false, error: "Failed to toggle status" }
  }
}

/** How many applications reference this opportunity — shown before delete. */
export async function getApplicationCount(opportunityId: string): Promise<number> {
  await requireAdmin()
  const supabase = createAdminClient()
  const { count, error } = await supabase
    .from("opportunity_applications")
    .select("id", { count: "exact", head: true })
    .eq("opportunity_id", opportunityId)
  if (error || count === null) throw new Error("Application count unavailable. Retry before deleting.")
  return count
}

// ── Benefactor submission review ────────────────────────────────────────────

/**
 * Approve a benefactor submission. Sets BOTH flags: the student-facing policy
 * requires `status = 'active'` AND `review_status = 'approved'`, so approving
 * without activating would leave it invisible.
 */
type ProgramReviewStatus = "approved" | "rejected" | "changes_requested"

async function resolveOpportunityReview(id: string, status: ProgramReviewStatus, notes?: string) {
  const reviewer = await requireAdmin()
  const message = notes?.trim()
  if (status !== "approved" && !message) return { success: false, error: "Describe the reason for this decision." }
  if (message && message.length > 3000) return { success: false, error: "Keep the review notes under 3000 characters." }

  const client = createAdminClient()
  const now = new Date().toISOString()
  const { data, error } = await client.from("opportunities").update({
    review_status: status,
    status: status === "approved" ? "active" : "draft",
    review_notes: message || null,
    reviewed_by: reviewer.id,
    reviewed_at: now,
    updated_at: now,
  }).eq("id", id).eq("review_status", "pending_review").not("benefactor_id", "is", null).select("id").maybeSingle()

  if (error) {
    console.error("Program review failed", error.code)
    return { success: false, error: "Could not record the program review. Try again." }
  }
  if (!data) return { success: false, error: "This program is no longer awaiting review. Refresh the review queue." }

  revalidatePath("/admin/opportunities")
  revalidatePath("/admin/opportunities/review")
  return { success: true }
}

export async function approveOpportunity(id: string, notes?: string) {
  return resolveOpportunityReview(id, "approved", notes)
}

export async function rejectOpportunity(id: string, notes: string) {
  return resolveOpportunityReview(id, "rejected", notes)
}

export async function requestChanges(id: string, notes: string) {
  return resolveOpportunityReview(id, "changes_requested", notes)
}

// ── Benefactor verification ─────────────────────────────────────────────────

export async function setBenefactorVerification(
  benefactorId: string,
  status: "verified" | "rejected" | "suspended" | "pending",
  notes?: string,
) {
  try {
    await requireAdmin()
    const supabase = createAdminClient()
    const { error } = await supabase
      .from("benefactors")
      .update({
        verification_status: status,
        verification_notes: notes ?? null,
        verified_at: status === "verified" ? new Date().toISOString() : null,
      })
      .eq("id", benefactorId)
    if (error) throw error

    revalidatePath("/admin/opportunities/review")
    return { success: true }
  } catch (error) {
    console.error("Error updating benefactor verification:", error)
    return { success: false, error: "Failed to update verification" }
  }
}
