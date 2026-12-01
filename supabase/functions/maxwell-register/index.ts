import { createClient } from "npm:@supabase/supabase-js@2.120.0";

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const secretKeysRaw = Deno.env.get("SUPABASE_SECRET_KEYS");
const secretKey = (secretKeysRaw ? JSON.parse(secretKeysRaw)["default"] : undefined)
  ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
if (!secretKey) throw new Error("No Supabase server key is configured.");
const apikeyOnlyFetch: typeof fetch = (input, init) => {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  if (headers.get("Authorization") === `Bearer ${secretKey}`) headers.delete("Authorization");
  return fetch(input, { ...init, headers });
};
const admin = createClient(supabaseUrl, secretKey, {
  global: { fetch: apikeyOnlyFetch },
  auth: { autoRefreshToken: false, persistSession: false },
});

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function respond(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return respond({ error: "Use POST to create an account." }, 405);

  let body: { alias?: unknown; password?: unknown; role?: unknown; setupCode?: unknown };
  try {
    body = await request.json();
  } catch {
    return respond({ error: "The account details could not be read." }, 400);
  }

  const alias = typeof body.alias === "string" ? body.alias.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";
  const role = body.role === "maxwell" ? "maxwell" : "applicant";
  if (!/^[a-z0-9_-]{3,24}$/.test(alias)) {
    return respond({ error: "Use 3–24 letters, numbers, underscores, or hyphens for your alias." }, 400);
  }
  if (password.length < 8 || password.length > 72) {
    return respond({ error: "Your passphrase must be between 8 and 72 characters." }, 400);
  }
  if (role === "maxwell" && (typeof body.setupCode !== "string" || !body.setupCode)) {
    return respond({ error: "Enter the one-time Maxwell setup code." }, 400);
  }

  const ip = request.headers.get("cf-connecting-ip")
    ?? request.headers.get("x-real-ip")
    ?? request.headers.get("x-forwarded-for")?.split(",")[0].trim()
    ?? "unknown";
  const ipDigest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${supabaseUrl}:${ip}`),
  );
  const { data: allowed, error: rateError } = await admin.rpc("maxwell_allow_registration", {
    p_ip_hash: hex(new Uint8Array(ipDigest)),
  });
  if (rateError) return respond({ error: "Account creation is unavailable right now." }, 503);
  if (!allowed) return respond({ error: "Too many account attempts. Try again in an hour." }, 429);

  const email = `${alias}@accounts.maxwell.invalid`;
  const { data, error: createError } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { alias },
  });
  if (createError || !data.user) {
    return respond({ error: "That alias may already be in use. Try another one." }, 409);
  }

  const userId = data.user.id;
  const { error: profileError } = await admin.from("maxwell_profiles").insert({ id: userId, alias });
  if (profileError) {
    await admin.auth.admin.deleteUser(userId);
    return respond({ error: "The account could not be saved. Try a different alias." }, 409);
  }

  if (role === "maxwell") {
    const { data: claimed, error: claimError } = await admin.rpc("claim_maxwell_admin", {
      p_code: body.setupCode,
      p_user_id: userId,
    });
    if (claimError || !claimed) {
      await admin.from("maxwell_profiles").delete().eq("id", userId);
      await admin.auth.admin.deleteUser(userId);
      return respond({ error: "The setup code is invalid or has already been used." }, 403);
    }
  }

  return respond({ ok: true });
});
