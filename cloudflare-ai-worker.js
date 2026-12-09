const ALLOWED_ORIGINS = new Set([
  "https://smart-trade-journal.rahulkumawatjp1.workers.dev",
  "https://rahul0250-afk.github.io"
]);
const MODEL = "@cf/meta/llama-3.1-8b-instruct";
const DEAL_COLUMNS = "deal_ticket,position_id,deal_time,time_msc,symbol,deal_type,entry_type,side,volume,price,profit,commission,swap,fee";

function corsHeaders(origin) {
  const allowed = ALLOWED_ORIGINS.has(origin) ? origin : "null";
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Vary": "Origin"
  };
}
function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(origin) }
  });
}
async function supabaseGet(env, path, accessToken) {
  const base = env.SUPABASE_URL.replace(/\/$/, "");
  const response = await fetch(base + path, {
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Authorization: "Bearer " + accessToken,
      Accept: "application/json"
    }
  });
  const body = await response.text();
  if (!response.ok) throw new Error("Supabase request failed (" + response.status + "): " + body.slice(0, 300));
  return body ? JSON.parse(body) : null;
}
function cleanText(value, max = 12000) {
  return String(value || "").trim().slice(0, max);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }
    if (request.method !== "POST") return json({ error: "Use POST for the assistant." }, 405, origin);
    if (!ALLOWED_ORIGINS.has(origin)) return json({ error: "This website origin is not allowed." }, 403, origin);
    if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY || !env.AI) {
      return json({ error: "Worker setup is incomplete. Check Supabase variables and the Workers AI binding." }, 500, origin);
    }

    try {
      const authHeader = request.headers.get("Authorization") || "";
      const accessToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
      if (!accessToken) return json({ error: "Please sign in again." }, 401, origin);

      // Verify the user's JWT with Supabase Auth. Never trust a user_id supplied by the browser.
      const authResponse = await fetch(env.SUPABASE_URL.replace(/\/$/, "") + "/auth/v1/user", {
        headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: "Bearer " + accessToken }
      });
      if (!authResponse.ok) return json({ error: "Your session is invalid or expired. Please sign in again." }, 401, origin);
      const authUser = await authResponse.json();
      if (!authUser || !authUser.id) return json({ error: "Unable to verify your account." }, 401, origin);

      const body = await request.json();
      const question = cleanText(body.message, 4000);
      if (!question) return json({ error: "Please type a question first." }, 400, origin);
      const language = cleanText(body.language || "Auto-detect", 60);
      const requestedDeviceId = cleanText(body.device_id, 100);

      // Every database request uses the verified user's JWT, so Supabase RLS remains in force.
      const subscriptions = await supabaseGet(
        env,
        "/rest/v1/user_subscriptions?select=status,current_end,created_at&order=created_at.desc&limit=1",
        accessToken
      );
      const sub = Array.isArray(subscriptions) ? subscriptions[0] : null;
      const end = sub && sub.current_end ? Date.parse(sub.current_end) : 0;
      if (!sub || String(sub.status || "").toLowerCase() !== "active" || !Number.isFinite(end) || end <= Date.now()) {
        return json({ error: "Your subscription is not active. Open Settings → Subscription to renew and use AI Assistant." }, 403, origin);
      }

      const devices = await supabaseGet(
        env,
        "/rest/v1/ea_devices?select=id,server,broker_name,is_active,last_seen_at,created_at&order=created_at.desc&limit=25",
        accessToken
      );
      const deviceList = Array.isArray(devices) ? devices : [];
      let device = requestedDeviceId ? deviceList.find(item => String(item.id) === requestedDeviceId) : deviceList[0];
      if (requestedDeviceId && !device) {
        return json({ error: "That MT5 account is not available for your signed-in user." }, 403, origin);
      }

      let deals = [];
      let journal = [];
      let snapshot = [];
      if (device) {
        const deviceFilter = encodeURIComponent(String(device.id));
        const [dealRows, journalRows, snapshotRows] = await Promise.all([
          supabaseGet(env, "/rest/v1/mt5_deals?select=" + DEAL_COLUMNS + "&device_id=eq." + deviceFilter + "&order=time_msc.desc&limit=150", accessToken),
          supabaseGet(env, "/rest/v1/journal_entries?select=entry_date,mood,went_well,improve,created_at,updated_at&device_id=eq." + deviceFilter + "&order=entry_date.desc&limit=30", accessToken),
          supabaseGet(env, "/rest/v1/mt5_account_snapshots?select=balance,equity,floating_profit,currency,updated_at&device_id=eq." + deviceFilter + "&order=updated_at.desc&limit=1", accessToken)
        ]);
        deals = Array.isArray(dealRows) ? dealRows : [];
        journal = Array.isArray(journalRows) ? journalRows : [];
        snapshot = Array.isArray(snapshotRows) ? snapshotRows : [];
      }

      const context = {
        account: device ? { broker: device.broker_name || "Not specified", server: device.server || "Not specified", last_seen_at: device.last_seen_at || null } : null,
        latest_account_snapshot: snapshot[0] || null,
        latest_deals: deals,
        journal_entries: journal,
        data_note: device ? "Only the latest 150 raw deal records and latest 30 journal entries are supplied. A position can contain multiple deal rows; do not assume each row is one complete trade." : "No MT5 account is connected/visible. Answer general trading questions, and clearly say journal-specific analysis is unavailable until data is synced."
      };

      const systemPrompt = [
        "You are Smart Trade Journal AI, a careful trading journal coach and educational assistant.",
        "Use the supplied account, trade and journal context when relevant. It belongs only to the authenticated user.",
        "Never claim you saw data that is not present. Mention data limits and dates when they matter.",
        "Analyze execution, entry/exit timing, wins/losses, symbols, repeated mistakes, overtrading, revenge trading, risk discipline and emotional notes only when supported by supplied records.",
        "For daily planning, create a practical checklist: market preparation, risk limits, setups to wait for, no-trade conditions, session review. Do not invent current prices or news.",
        "Do not give guaranteed profits or deterministic buy/sell signals. Do not tell the user to place a specific live trade. Explain uncertainty and risk.",
        "Explain jargon simply and be constructive, specific and beginner-friendly.",
        "Reply in the user's selected language when one is selected; otherwise automatically detect the language of their latest message. Hinglish should receive natural Hinglish.",
        "Use readable headings and concise bullet points. If there is insufficient personal data, say so and offer a useful general framework."
      ].join(" ");
      const prompt = "USER LANGUAGE PREFERENCE: " + language +
        "\n\nPRIVATE JOURNAL CONTEXT (verified user-scoped records):\n" + JSON.stringify(context) +
        "\n\nUSER QUESTION:\n" + question;

      const result = await env.AI.run(MODEL, {
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: prompt }
        ],
        max_tokens: 1100,
        temperature: 0.35
      });
      const answer = result && (result.response || result.output_text || result.text);
      if (!answer) return json({ error: "The AI model returned an empty answer. Please try again." }, 502, origin);
      return json({ answer, model: MODEL, data_used: { device: !!device, deals: deals.length, journal_entries: journal.length } }, 200, origin);
    } catch (error) {
      console.error("STJ AI request failed:", error);
      return json({ error: "Assistant could not complete this request. Check the Worker logs and try again." }, 500, origin);
    }
  }
};
