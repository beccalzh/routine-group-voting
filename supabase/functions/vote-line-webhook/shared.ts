// Shared helpers for the voting Edge Functions (copied into each function folder).
import postgres from "npm:postgres@3.4.5";

export const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, {
  prepare: false,
  max: 3,
  idle_timeout: 20,
});

export const env = (k: string) => Deno.env.get(k) ?? "";

// Session signing key: VOTE_SESSION_SECRET if set, otherwise derived from the project's
// service role key (always present in Edge Functions, never sent to the browser).
function sessionSecret(): string {
  const own = env("VOTE_SESSION_SECRET");
  if (own) return own;
  const srk = env("SUPABASE_SERVICE_ROLE_KEY");
  return srk ? `vote-session:${srk}` : "";
}

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(s: string): Uint8Array {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

async function hmacKey(secret: string) {
  return await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function hmacBase64(secret: string, body: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(body));
  let s = "";
  for (const b of new Uint8Array(sig)) s += String.fromCharCode(b);
  return btoa(s);
}

// Session token: base64url(json).base64url(hmac)
export async function signSession(uid: string, days = 30): Promise<string> {
  const secret = sessionSecret();
  if (!secret) throw new Error("no session secret available");
  const payload = b64url(enc.encode(JSON.stringify({ uid, exp: Date.now() + days * 864e5 })));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(payload));
  return `${payload}.${b64url(new Uint8Array(sig))}`;
}

export async function verifySession(token: string | null): Promise<string | null> {
  if (!token) return null;
  const secret = sessionSecret();
  const [payload, sig] = token.split(".");
  if (!secret || !payload || !sig) return null;
  const ok = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret),
    b64urlDecode(sig),
    enc.encode(payload),
  );
  if (!ok) return null;
  try {
    const { uid, exp } = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
    if (typeof uid !== "string" || Date.now() > exp) return null;
    return uid;
  } catch {
    return null;
  }
}

const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
export function randomCode(n = 8): string {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
}

// Find or create a user from a LINE userId; refresh name/avatar.
export async function upsertLineUser(
  lineUserId: string,
  name: string,
  avatar: string | null,
  friend?: boolean,
): Promise<string> {
  return await sql.begin(async (tx) => {
    const found = await tx`
      select user_id from voting.identities
      where provider = 'line' and provider_uid = ${lineUserId}`;
    if (found.length) {
      const uid = found[0].user_id as string;
      if (friend === undefined) {
        await tx`update voting.users set display_name = ${name}, avatar_url = ${avatar} where id = ${uid}`;
      } else {
        await tx`update voting.users set display_name = ${name}, avatar_url = ${avatar}, line_friend = ${friend} where id = ${uid}`;
      }
      return uid;
    }
    const [u] = await tx`
      insert into voting.users (display_name, avatar_url, line_friend)
      values (${name}, ${avatar}, ${friend ?? false}) returning id`;
    await tx`
      insert into voting.identities (user_id, provider, provider_uid)
      values (${u.id}, 'line', ${lineUserId})`;
    return u.id as string;
  });
}
