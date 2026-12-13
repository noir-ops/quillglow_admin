import { createHmac, timingSafeEqual } from "node:crypto"
import { type NextRequest, NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/admin"
import { sendEmail } from "@/lib/mailersend"

// Public key for the provider's URL-validation ping only.
const validationPingKey = "test_Am3L1GuOIc4blLUuHqAPxxwkZaJyEk8G"

function matchesSignature(rawBody: Buffer, signature: string, secret: string) {
  const digest = createHmac("sha256", secret).update(rawBody).digest()
  return timingSafeEqual(digest, Buffer.from(signature, "hex"))
}

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)

/** Recipients: ADMIN_NOTIFY_EMAILS, falling back to ADMIN_EMAILS (comma-separated). */
async function alertAdmins(a: { heading: string; ticketNumber: string | null; fromName: string; fromEmail: string; subject: string; message: string }) {
  const to = Array.from(new Set((process.env.ADMIN_NOTIFY_EMAILS || process.env.ADMIN_EMAILS || "").split(",").map((e) => e.trim()).filter(Boolean)))
  if (to.length === 0 || !process.env.MAILERSEND_API_KEY) return
  const preview = a.message.length > 1500 ? `${a.message.slice(0, 1500)}…` : a.message
  const base = (process.env.ADMIN_APP_URL || "").replace(/\/$/, "")
  const html = `<div style="font-family:system-ui,sans-serif;max-width:560px"><h2>${esc(a.heading)}</h2>
    <p><b>From:</b> ${esc(a.fromName)} &lt;${esc(a.fromEmail)}&gt;</p>${a.ticketNumber ? `<p><b>Ticket:</b> ${esc(a.ticketNumber)}</p>` : ""}
    <p><b>Subject:</b> ${esc(a.subject)}</p><div style="white-space:pre-wrap;border-left:3px solid #ddd;padding:8px 12px">${esc(preview)}</div>
    ${base ? `<p><a href="${base}/admin/contacts?status=open">Open in the admin panel →</a></p>` : ""}</div>`
  for (const email of to) {
    try {
      await sendEmail({
        to: email,
        toName: "QuillGlow Admin",
        subject: `[QuillGlow] ${a.heading}${a.ticketNumber ? ` ${a.ticketNumber}` : ""}: ${a.subject}`.slice(0, 200),
        html,
        text: `${a.heading}\nFrom: ${a.fromName} <${a.fromEmail}>\nSubject: ${a.subject}\n\n${preview}`,
        replyTo: a.fromEmail,
      } as any)
    } catch (err) {
      console.error("[inbound] admin alert failed:", err)
    }
  }
}

export async function POST(request: NextRequest) {
  try {
    const signature = request.headers.get("signature") ?? request.headers.get("x-mailersend-signature")
    if (!signature || !/^[a-f0-9]{64}$/i.test(signature)) {
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 })
    }

    const rawBody = Buffer.from(await request.arrayBuffer())
    const secret = process.env.MAILERSEND_WEBHOOK_SECRET
    const validDelivery = Boolean(secret && secret !== validationPingKey && matchesSignature(rawBody, signature, secret))
    const validTestPing = matchesSignature(rawBody, signature, validationPingKey)
    if (!validDelivery && !validTestPing) {
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 })
    }

    let payload
    try {
      payload = JSON.parse(rawBody.toString("utf8"))
    } catch {
      return NextResponse.json({ error: "Invalid payload" }, { status: 400 })
    }
    if (payload?.type === "webhook.test") return NextResponse.json({ success: true })
    if (!validDelivery) return NextResponse.json({ error: "Invalid signature" }, { status: 401 })

    const email = payload?.type === "inbound.message" ? payload.data : payload
    const address = email?.from?.email ?? email?.from?.address
    const text = email?.text
    if (typeof address !== "string" || !address.includes("@") || typeof text !== "string" || !text.trim()) {
      return NextResponse.json({ error: "Invalid payload" }, { status: 400 })
    }
    const subject = typeof email.subject === "string" ? email.subject : "Re: Support Request"
    const senderName = typeof email.from.name === "string" && email.from.name ? email.from.name : address.split("@")[0]
    const messageId = email.headers?.["Message-ID"] ?? email.headers?.["message-id"] ?? email.id

    const supabase = createAdminClient()

    const ticketMatch = subject.match(/#([A-Za-z0-9-]+)/)
    const ticketNumber = ticketMatch ? ticketMatch[1] : null

    let threadId = null
    let parentId = null

    if (ticketNumber) {
      const { data: originalMessage } = await supabase
        .from("contact_messages")
        .select("id, thread_id")
        .eq("ticket_number", ticketNumber)
        .eq("email", address)
        .order("created_at", { ascending: true })
        .limit(1)
        .single()

      if (originalMessage) {
        threadId = originalMessage.thread_id || originalMessage.id
        parentId = originalMessage.id
      }
    }

    if (!threadId) {
      const { data: recentMessages } = await supabase
        .from("contact_messages")
        .select("id, thread_id")
        .eq("email", address)
        .order("created_at", { ascending: false })
        .limit(1)
        .single()

      if (recentMessages) {
        threadId = recentMessages.thread_id || recentMessages.id
        parentId = recentMessages.id
      }
    }

    const { data: newMessage, error: insertError } = await supabase
      .from("contact_messages")
      .insert({
        name: senderName,
        email: address,
        subject,
        message: text,
        status: "pending",
        thread_id: threadId,
        parent_id: parentId,
        is_admin_reply: false,
        sent_via_email: true,
        ticket_number: ticketNumber,
        email_message_id: typeof messageId === "string" ? messageId : null,
      })
      .select()
      .single()

    if (insertError) {
      console.error("[inbound] message insert failed", { code: insertError.code })
      return NextResponse.json({ error: "Failed to save message" }, { status: 500 })
    }

    console.log("[v0] Inbound email saved as contact message:", newMessage.id)

    // Alert the team. The ticket itself is reopened by the database
    // (scripts/067) so it shows under Open; this makes sure someone hears
    // about it. Best effort — never fails the inbound webhook.
    await alertAdmins({
      heading: parentId ? "A learner replied by email" : "New support email",
      ticketNumber: ticketNumber ?? null,
      fromName: senderName,
      fromEmail: address,
      subject,
      message: text,
    })

    return NextResponse.json({ success: true, messageId: newMessage.id })
  } catch {
    console.error("[inbound] delivery processing failed")
    return NextResponse.json({ error: "Internal server error" }, { status: 500 })
  }
}
