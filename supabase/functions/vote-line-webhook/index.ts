// vote-line-webhook: Messaging API webhook for the voting LINE Official Account.
// follow   -> greet with a "建立我的主控台" button (account is created only when tapped)
// postback -> action=create: create the account, reply with the dashboard link
// unfollow -> mark as not a friend (no reminders)
// message  -> dashboard button if the account exists, otherwise the create button
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { env, hmacBase64, sql, upsertLineUser } from "./shared.ts";

const SECRET = env("VOTE_LINE_CHANNEL_SECRET");
const TOKEN = env("VOTE_LINE_ACCESS_TOKEN");
const LIFF_ID = env("VOTE_LIFF_ID");

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function lineApi(path: string, body?: unknown) {
  const res = await fetch(`https://api.line.me${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) console.error("LINE API", path, res.status, await res.text());
  return res;
}

function createMessage(text: string) {
  return {
    type: "template",
    altText: `${text} 點「建立我的主控台」開始使用。`,
    template: {
      type: "buttons",
      text: text.slice(0, 160),
      actions: [{ type: "postback", label: "建立我的主控台", data: "action=create", displayText: "建立我的主控台" }],
    },
  };
}

async function existingUser(lineUserId: string): Promise<string | null> {
  const r = await sql`select user_id from voting.identities where provider = 'line' and provider_uid = ${lineUserId}`;
  return r.length ? (r[0].user_id as string) : null;
}

function dashboardMessage(text: string) {
  const uri = `https://liff.line.me/${LIFF_ID}`;
  return {
    type: "template",
    altText: `${text} 進入我的主控台：${uri}`,
    template: {
      type: "buttons",
      text: text.slice(0, 160),
      actions: [{ type: "uri", label: "進入我的主控台", uri }],
    },
  };
}

async function reply(replyToken: string, messages: unknown[]) {
  await lineApi("/v2/bot/message/reply", { replyToken, messages });
}

async function profile(userId: string) {
  const res = await lineApi(`/v2/bot/profile/${encodeURIComponent(userId)}`);
  if (!res.ok) return { displayName: "LINE 使用者", pictureUrl: null };
  const p = await res.json();
  return { displayName: p.displayName ?? "LINE 使用者", pictureUrl: p.pictureUrl ?? null };
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok");
  const raw = await req.text();
  if (!SECRET || !TOKEN) {
    console.error("VOTE_LINE_CHANNEL_SECRET / VOTE_LINE_ACCESS_TOKEN not set");
    return new Response("not configured", { status: 500 });
  }
  const sig = req.headers.get("x-line-signature") ?? "";
  const expected = await hmacBase64(SECRET, raw);
  if (!timingSafeEqual(sig, expected)) return new Response("bad signature", { status: 401 });

  const body = JSON.parse(raw);
  for (const ev of body.events ?? []) {
    try {
      const userId: string | undefined = ev.source?.type === "user" ? ev.source.userId : undefined;
      if (ev.type === "follow" && userId) {
        const p = await profile(userId);
        if (await existingUser(userId)) {
          await upsertLineUser(userId, p.displayName, p.pictureUrl, true);
          await reply(ev.replyToken, [dashboardMessage(`歡迎回來 ${p.displayName}！你的主控台還在，點下面進入。`)]);
        } else {
          await reply(ev.replyToken, [
            createMessage(`嗨 ${p.displayName}！點下面的按鈕建立你的主控台，之後主揪開的活動投票都會出現在這裡。`),
          ]);
        }
      } else if (ev.type === "postback" && userId && ev.replyToken) {
        if (String(ev.postback?.data ?? "") === "action=create") {
          const p = await profile(userId);
          const existed = await existingUser(userId);
          await upsertLineUser(userId, p.displayName, p.pictureUrl, true);
          await reply(ev.replyToken, [
            dashboardMessage(existed
              ? "你的主控台已經建立過了，點下面進入。"
              : `${p.displayName} 的主控台建立好了！點下面進入，查看正在進行的投票。`),
          ]);
        }
      } else if (ev.type === "unfollow" && userId) {
        await sql`
          update voting.users set line_friend = false
          where id = (select user_id from voting.identities where provider = 'line' and provider_uid = ${userId})`;
      } else if (ev.type === "message" && userId && ev.replyToken) {
        const p = await profile(userId);
        if (await existingUser(userId)) {
          await upsertLineUser(userId, p.displayName, p.pictureUrl, true);
          await reply(ev.replyToken, [dashboardMessage("點下面的按鈕進入你的主控台，查看正在進行的投票。")]);
        } else {
          await reply(ev.replyToken, [createMessage("你還沒有主控台，點下面的按鈕建立一個。")]);
        }
      }
    } catch (e) {
      console.error("event failed", ev.type, e);
    }
  }
  return new Response("ok");
});
