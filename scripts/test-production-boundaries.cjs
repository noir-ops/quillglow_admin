const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")
const { runInThisContext } = require("node:vm")
const { test } = require("node:test")
const ts = require("typescript")

const root = join(__dirname, "..")

function load(file, stubs) {
  const fullPath = join(root, file)
  const compiled = ts.transpileModule(readFileSync(fullPath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const module = { exports: {} }
  runInThisContext(`(function (require, exports) { ${compiled}\n })`, { filename: fullPath })(
    (name) => Object.hasOwn(stubs, name) ? stubs[name] : require(name),
    module.exports,
  )
  return module.exports
}

const protectedActions = [
  "blogs", "contacts", "curriculum", "disbursements", "feedback",
  "institutions", "partnerships", "reports", "user-emails", "users",
]

for (const segment of protectedActions) {
  test(`${segment} actions check admin access before using the service client`, async () => {
    let user = null
    let admin = false
    let serviceCalls = 0
    let attempts = 0
    const denied = new Error("Admin login required")
    const { requireAdmin } = load("lib/auth/require-admin.ts", {
      "server-only": {},
      "@/lib/supabase/server": { createClient: async () => ({ auth: { getUser: async () => ({ data: { user } }) } }) },
      "@/lib/auth/admin": { isAdminUser: async () => admin },
      "next/navigation": { redirect: () => { attempts++; throw denied } },
    })
    const actions = load(`app/admin/(protected)/${segment}/actions.ts`, {
      "@/lib/auth/require-admin": { requireAdmin },
      "@/lib/supabase/admin": {
        createAdminClient: () => { serviceCalls++; throw new Error("Unexpected service access") },
      },
      "@/lib/mailersend": {},
      "@/lib/fetch-all": {},
      "next/cache": {},
    })
    const entries = Object.values(actions)
    assert.ok(entries.length, "Expected protected exports")
    for (const identity of [null, { id: "ordinary-learner" }]) {
      user = identity
      for (const action of entries) {
        await assert.rejects(() => action(), (error) => error === denied)
      }
    }
    assert.equal(attempts, entries.length * 2)
    assert.equal(serviceCalls, 0)
    admin = true
    assert.equal(await requireAdmin(), user)
  })
}

test("support replies send threading fields using SDK-compatible JSON", async () => {
  let payload
  const sdk = require("mailersend")
  const { sendEmail } = load("lib/mailersend.tsx", {
    "server-only": {},
    mailersend: {
      ...sdk,
      MailerSend: class {
        email = {
          send: async params => {
            payload = JSON.parse(JSON.stringify(params))
            return { headers: { "x-message-id": "fixture-reply" } }
          },
        }
      },
    },
  })

  const result = await sendEmail({
    to: "test@example.test", toName: "Test", subject: "Reply", html: "<p>Reply</p>",
    text: "Reply", inReplyTo: "first-message", references: "first-message",
  })
  assert.equal(result.messageId, "fixture-reply")
  assert.equal(payload.in_reply_to, "first-message")
  assert.deepEqual(payload.references, ["first-message"])
})

test("inbound email requires a signed delivery and saves the documented provider payload", async () => {
  const { createHmac } = require("node:crypto")
  const secret = "inbound-fixture-only"
  const previous = process.env.MAILERSEND_WEBHOOK_SECRET
  process.env.MAILERSEND_WEBHOOK_SECRET = secret
  const inserts = []
  const lookups = []
  const { POST } = load("app/api/mailersend/inbound/route.ts", {
    "next/server": { NextResponse: Response },
    "@/lib/mailersend": {},
    "@/lib/supabase/admin": {
      createAdminClient: () => ({
        from(table) {
          assert.equal(table, "contact_messages")
          const filters = {}
          const query = {
            select: () => query, order: () => query, limit: () => query,
            eq(key, value) { filters[key] = value; return query },
            single: async () => { lookups.push(filters); return { data: null } },
            insert(message) {
              inserts.push(message)
              return { select: () => ({ single: async () => ({ data: { id: "fixture-message-id" } }) }) }
            },
          }
          return query
        },
      }),
    },
  })
  function delivery(body, signature) {
    return new Request("https://example.test/api/mailersend/inbound", {
      method: "POST", body, headers: signature ? { signature } : {},
    })
  }
  try {
    const body = JSON.stringify({
      type: "inbound.message",
      data: {
        id: "fixture-provider-id", from: { email: "learner@example.test", name: "Learner" },
        subject: "Re: #QT-123", text: "My reply", headers: { "Message-ID": "<fixture@example.test>" },
      },
    })
    const sign = (value) => createHmac("sha256", secret).update(value).digest("hex")
    assert.equal((await POST(delivery(body))).status, 401)
    assert.equal((await POST(delivery(body, sign("different body")))).status, 401)
    assert.equal((await POST(delivery("{", sign("{")))).status, 400)
    assert.equal(inserts.length, 0)
    const response = await POST(delivery(body, sign(body)))
    assert.equal(response.status, 200)
    assert.deepEqual(lookups[0], { ticket_number: "QT-123", email: "learner@example.test" })
    assert.equal(inserts[0].message, "My reply")
    assert.equal(inserts[0].email_message_id, "<fixture@example.test>")
  } finally {
    if (previous === undefined) delete process.env.MAILERSEND_WEBHOOK_SECRET
    else process.env.MAILERSEND_WEBHOOK_SECRET = previous
  }
})
