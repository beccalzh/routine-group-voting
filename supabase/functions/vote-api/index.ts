// vote-api: JSON API for the voting website.
// POST { action, ...params } with header Authorization: Bearer <session token>.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { env, randomCode, signSession, sql, upsertLineUser, verifySession } from "./shared.ts";

// Private bucket for event cover images and attachments. Files are only reachable through
// short-lived signed URLs handed out by this API.
const BUCKET = "voting-files";
const MAX_FILE = 10 * 1024 * 1024;
const MAX_ATTACHMENTS = 5;
const storage = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), {
  auth: { persistSession: false },
}).storage.from(BUCKET);

async function removeObjects(paths: string[]) {
  if (!paths.length) return;
  const { error } = await storage.remove(paths);
  if (error) console.error("storage remove", error);
}

async function eventFiles(eventId: string) {
  const rows = await sql`
    select id, kind, path, name, mime, size from voting.event_files
    where event_id = ${eventId} order by kind desc, created_at`;
  const out = [];
  for (const r of rows) {
    const { data } = await storage.createSignedUrl(r.path, 60 * 60 * 6);
    out.push({ id: r.id, kind: r.kind, name: r.name, mime: r.mime, size: r.size, url: data?.signedUrl ?? null });
  }
  return out;
}

function capacity(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  need(Number.isInteger(n) && n >= 1 && n <= 10000, 400, "人數上限要是 1 以上的整數");
  return n;
}

const ALLOWED_ORIGINS = env("VOTE_ALLOWED_ORIGINS").split(",").map((s) => s.trim()).filter(Boolean);

function cors(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") ?? "";
  const allow = ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.includes(origin) ? origin || "*" : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Headers": "authorization, content-type, x-client-info, apikey, x-session",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
const need = (cond: unknown, status: number, msg: string) => {
  if (!cond) throw new HttpError(status, msg);
};
const str = (v: unknown, max: number, required = false): string | null => {
  if (v === undefined || v === null || v === "") {
    need(!required, 400, "缺少必要欄位");
    return null;
  }
  need(typeof v === "string", 400, "欄位格式錯誤");
  const s = (v as string).trim();
  need(s.length <= max, 400, "文字太長");
  need(!required || s.length > 0, 400, "缺少必要欄位");
  return s || null;
};
const time = (v: unknown, required = false): string | null => {
  const s = str(v, 40, required);
  if (!s) return null;
  need(!Number.isNaN(Date.parse(s)), 400, "時間格式錯誤");
  return new Date(s).toISOString();
};

// Organizer's transfer details for an event (all optional).
function payment(p: Record<string, unknown>) {
  const feeRaw = p.feeAmount;
  let fee: number | null = null;
  if (feeRaw !== undefined && feeRaw !== null && feeRaw !== "") {
    fee = Number(feeRaw);
    need(Number.isInteger(fee) && fee >= 0 && fee <= 1000000, 400, "費用格式錯誤");
  }
  const code = str(p.bankCode, 3);
  need(!code || /^[0-9]{3}$/.test(code), 400, "銀行代碼要是 3 位數字");
  const account = str(p.bankAccount, 24)?.replace(/\s/g, "") ?? null;
  need(!account || /^[0-9-]{6,20}$/.test(account), 400, "帳號只能有數字或 -");
  need(!account || code, 400, "請填銀行代碼");
  return { fee, code, label: str(p.bankLabel, 40), account };
}

async function verifyLineIdToken(idToken: string) {
  const channelId = env("VOTE_LINE_LOGIN_CHANNEL_ID");
  need(channelId, 500, "伺服器尚未設定 LINE Login");
  const res = await fetch("https://api.line.me/oauth2/v2.1/verify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id_token: idToken, client_id: channelId }),
  });
  need(res.ok, 401, "LINE 登入驗證失敗，請重新登入");
  const p = await res.json();
  return { sub: p.sub as string, name: (p.name as string) || "LINE 使用者", picture: (p.picture as string) || null };
}

async function membership(groupId: string, uid: string) {
  const r = await sql`
    select m.role from voting.group_members m join voting.groups g on g.id = m.group_id
    where m.group_id = ${groupId} and m.user_id = ${uid} and g.archived_at is null`;
  return (r[0]?.role as string | undefined) ?? null;
}

async function loadEvent(slug: string) {
  const r = await sql`
    select e.*, g.name as group_name, g.invite_code as group_code,
           (not e.cancelled and now() < e.vote_deadline) as is_open,
           u.display_name as creator_name
    from voting.events e
    join voting.groups g on g.id = e.group_id
    join voting.users u on u.id = e.creator_id
    where e.slug = ${slug} and g.archived_at is null`;
  need(r.length, 404, "找不到這個活動");
  return r[0];
}

async function loadPoll(slug: string) {
  const r = await sql`
    select p.*, g.name as group_name, g.invite_code as group_code, u.display_name as creator_name,
           (not p.closed and (p.deadline is null or now() < p.deadline)) as is_open
    from voting.date_polls p
    join voting.groups g on g.id = p.group_id
    join voting.users u on u.id = p.creator_id
    where p.slug = ${slug} and g.archived_at is null`;
  need(r.length, 404, "找不到這個日期投票");
  return r[0];
}

// Co-hosts (role "admin") can add and remove ordinary members. Flip to false to keep that owner-only.
const ADMIN_MANAGES_MEMBERS = true;
const isHost = (role: string | null) => role === "owner" || role === "admin";

// May this user create events / date polls in the group?
async function canCreateIn(groupId: string, uid: string) {
  const r = await sql`
    select g.create_policy, m.role from voting.groups g
    left join voting.group_members m on m.group_id = g.id and m.user_id = ${uid}
    where g.id = ${groupId} and g.archived_at is null`;
  if (!r.length || !r[0].role) return { ok: false, msg: "你不是這個群組的成員" };
  if (r[0].create_policy === "admins" && !isHost(r[0].role)) {
    return { ok: false, msg: "這個群組只有主揪和共同主揪可以開活動" };
  }
  return { ok: true, msg: "" };
}

async function canManage(ev: { creator_id: string; group_id: string }, uid: string) {
  if (ev.creator_id === uid) return true;
  const role = await membership(ev.group_id, uid);
  return role === "owner" || role === "admin";
}

// Tell the organizer (via the LINE bot) that someone replied. Best effort: never fails the vote.
async function notifyOrganizer(ev: Record<string, unknown>, uid: string, choice: string, note: string | null) {
  try {
    await pushToOrganizer(ev, uid, choice, note);
  } catch (e) {
    console.error("notify error", e);
  }
}

async function pushToOrganizer(ev: Record<string, unknown>, uid: string, choice: string, note: string | null) {
  // Off by default (organizer asked not to be notified). Set secret VOTE_NOTIFY_ORGANIZER=on to enable.
  if (env("VOTE_NOTIFY_ORGANIZER") !== "on") return;
  const token = env("VOTE_LINE_ACCESS_TOKEN");
  if (!token || ev.creator_id === uid) return;
  const r = await sql`
    select i.provider_uid as line_uid, u.line_friend
    from voting.identities i join voting.users u on u.id = i.user_id
    where i.user_id = ${ev.creator_id as string} and i.provider = 'line'`;
  if (!r.length || !r[0].line_friend) return;
  const [voter] = await sql`select display_name from voting.users where id = ${uid}`;
  const [c] = await sql`
    select count(*) filter (where choice = 'yes')::int as yes,
           coalesce(sum(plus_count) filter (where choice = 'yes'), 0)::int as plus
    from voting.votes where event_id = ${ev.id as string}`;
  const label = ({ yes: "參加", no: "不參加", maybe: "可能" } as Record<string, string>)[choice];
  const liff = env("VOTE_LIFF_ID");
  const link = liff ? `\nhttps://liff.line.me/${liff}?e=${ev.slug}&manage=1` : "";
  const text = `【${ev.title}】\n${voter?.display_name ?? "有人"} 回覆：${label}` +
    (note ? `\n留言：${note}` : "") + `\n目前 ${c.yes + c.plus} 人參加${link}`;
  try {
    const res = await fetch("https://api.line.me/v2/bot/message/push", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ to: r[0].line_uid, messages: [{ type: "text", text: text.slice(0, 4900) }] }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) console.error("push failed", res.status, await res.text());
  } catch (e) {
    console.error("push error", e);
  }
}

type Handler = (p: Record<string, unknown>, uid: string | null) => Promise<unknown>;

const actions: Record<string, Handler> = {
  async login(p) {
    const idToken = str(p.idToken, 4000, true)!;
    const line = await verifyLineIdToken(idToken);
    const uid = await upsertLineUser(line.sub, line.name, line.picture);
    const token = await signSession(uid);
    const [user] = await sql`select id, display_name, avatar_url, line_friend from voting.users where id = ${uid}`;
    return { token, user };
  },

  async me(_p, uid) {
    need(uid, 401, "請先登入");
    // Archived groups are kept 30 days so the organizer can restore them, then removed for good.
    const stale = await sql`
      select f.path from voting.event_files f join voting.events e on e.id = f.event_id
      join voting.groups g on g.id = e.group_id where g.archived_at < now() - interval '30 days'`;
    await removeObjects(stale.map((r) => r.path as string));
    await sql`delete from voting.groups where archived_at < now() - interval '30 days'`;
    const [user] = await sql`select id, display_name, avatar_url, line_friend from voting.users where id = ${uid}`;
    need(user, 401, "請重新登入");
    const events = await sql`
      select e.slug, e.title, e.location, e.starts_at, e.vote_deadline, e.cancelled, e.capacity,
             (not e.cancelled and now() < e.vote_deadline) as is_open,
             g.name as group_name, (e.creator_id = ${uid}) as is_mine,
             v.choice as my_choice,
             (select count(*) from voting.votes x where x.event_id = e.id and x.choice = 'yes')::int as yes_count,
             (select coalesce(sum(x.plus_count),0) from voting.votes x where x.event_id = e.id and x.choice = 'yes')::int as plus_total
      from voting.events e
      join voting.group_members m on m.group_id = e.group_id and m.user_id = ${uid}
      join voting.groups g on g.id = e.group_id and g.archived_at is null
      left join voting.votes v on v.event_id = e.id and v.user_id = ${uid}
      where e.vote_deadline > now() - interval '60 days'
      order by e.vote_deadline asc
      limit 200`;
    const groups = await sql`
      select g.id, g.name, g.invite_code, m.role, g.create_policy,
             (g.create_policy = 'all' or m.role in ('owner', 'admin')) as can_create,
             (select count(*) from voting.group_members x where x.group_id = g.id)::int as member_count
      from voting.groups g join voting.group_members m on m.group_id = g.id and m.user_id = ${uid}
      where g.archived_at is null
      order by g.created_at desc`;
    const archivedGroups = await sql`
      select name, invite_code, archived_at, archived_at + interval '30 days' as purge_at
      from voting.groups where owner_id = ${uid} and archived_at is not null order by archived_at desc`;
    const polls = await sql`
      select p.slug, p.title, p.deadline, g.name as group_name, (p.creator_id = ${uid}) as is_mine,
             (not p.closed and (p.deadline is null or now() < p.deadline)) as is_open,
             exists (select 1 from voting.date_votes dv join voting.date_options o on o.id = dv.option_id
                     where o.poll_id = p.id and dv.user_id = ${uid}) as voted,
             (select count(distinct dv.user_id) from voting.date_votes dv join voting.date_options o on o.id = dv.option_id
              where o.poll_id = p.id)::int as voter_count
      from voting.date_polls p
      join voting.group_members m on m.group_id = p.group_id and m.user_id = ${uid}
      join voting.groups g on g.id = p.group_id and g.archived_at is null
      where p.created_at > now() - interval '60 days'
      order by p.created_at desc limit 50`;
    const [lastBank] = await sql`
      select bank_code, bank_label, bank_account from voting.events
      where creator_id = ${uid} and bank_account is not null order by created_at desc limit 1`;
    return { user, events, groups, polls, archivedGroups, lastBank: lastBank ?? null };
  },

  async createGroup(p, uid) {
    need(uid, 401, "請先登入");
    const name = str(p.name, 60, true)!;
    return await sql.begin(async (tx) => {
      const [g] = await tx`
        insert into voting.groups (name, invite_code, owner_id)
        values (${name}, ${randomCode(8)}, ${uid}) returning id, name, invite_code`;
      await tx`insert into voting.group_members (group_id, user_id, role) values (${g.id}, ${uid}, 'owner')`;
      return { group: g };
    });
  },

  async group(p, uid) {
    need(uid, 401, "請先登入");
    const code = str(p.code, 20, true)!;
    const r = await sql`select id, name, invite_code, owner_id, join_policy, create_policy, archived_at from voting.groups where invite_code = ${code}`;
    need(r.length, 404, "找不到這個群組");
    const g = r[0];
    if (g.archived_at) {
      need(g.owner_id === uid, 404, "這個群組已經被主揪刪除");
      return { group: { id: g.id, name: g.name, invite_code: g.invite_code }, archived: true, archived_at: g.archived_at,
               role: "owner", members: [], events: [], polls: [] };
    }
    const role = await membership(g.id, uid!);
    const isOwner = g.owner_id === uid;
    const managesMembers = isOwner || (ADMIN_MANAGES_MEMBERS && role === "admin");
    // Only the group's 主揪 and 共同主揪 see who else is in the group; everyone else gets a count.
    const [{ n: memberCount }] = await sql`select count(*)::int as n from voting.group_members where group_id = ${g.id}`;
    const memberRows = managesMembers
      ? await sql`
          select u.id as user_id, u.display_name, u.avatar_url, m.role from voting.group_members m
          join voting.users u on u.id = m.user_id where m.group_id = ${g.id} order by m.joined_at`
      : [];
    // Only people who manage members get member ids (needed to remove someone or change roles).
    const members = memberRows.map((m) => (managesMembers ? m : { ...m, user_id: undefined }));
    // People the owner already shares another group with, who are not in this one yet.
    const candidates = managesMembers
      ? await sql`
          select distinct u.id as user_id, u.display_name, u.avatar_url
          from voting.group_members mine
          join voting.groups og on og.id = mine.group_id and og.archived_at is null
          join voting.group_members other on other.group_id = mine.group_id and other.user_id <> ${uid}
          join voting.users u on u.id = other.user_id
          where mine.user_id = ${uid} and mine.role in ('owner', 'admin') and mine.group_id <> ${g.id}
            and not exists (select 1 from voting.group_members x where x.group_id = ${g.id} and x.user_id = u.id)
          order by u.display_name limit 200`
      : [];
    const events = role
      ? await sql`
          select slug, title, starts_at, vote_deadline, (not cancelled and now() < vote_deadline) as is_open
          from voting.events where group_id = ${g.id} order by vote_deadline desc limit 50`
      : [];
    const polls = role
      ? await sql`
          select slug, title, deadline, (not closed and (deadline is null or now() < deadline)) as is_open
          from voting.date_polls where group_id = ${g.id} order by created_at desc limit 30`
      : [];
    return { group: { id: g.id, name: g.name, invite_code: g.invite_code, create_policy: g.create_policy },
             archived: false, role, isOwner, managesMembers, memberCount: role ? memberCount : 0,
             canCreate: !!role && (g.create_policy === "all" || isHost(role)),
             members, candidates, events, polls };
  },

  async joinGroup(p, uid) {
    need(uid, 401, "請先登入");
    const code = str(p.code, 20, true)!;
    const r = await sql`select id, join_policy from voting.groups where invite_code = ${code} and archived_at is null`;
    need(r.length, 404, "找不到這個群組");
    await sql`insert into voting.group_members (group_id, user_id) values (${r[0].id}, ${uid}) on conflict do nothing`;
    return { ok: true };
  },

  async renameGroup(p, uid) {
    need(uid, 401, "請先登入");
    const code = str(p.code, 20, true)!;
    const name = str(p.name, 60, true)!;
    const r = await sql`
      update voting.groups set name = ${name}
      where invite_code = ${code} and owner_id = ${uid} and archived_at is null returning 1`;
    need(r.length, 403, "只有建立群組的主揪可以改名稱");
    return { ok: true };
  },

  async addMembers(p, uid) {
    need(uid, 401, "請先登入");
    const code = str(p.code, 20, true)!;
    const r = await sql`select id, owner_id from voting.groups where invite_code = ${code} and archived_at is null`;
    need(r.length, 404, "找不到這個群組");
    const myRole = await membership(r[0].id, uid!);
    need(r[0].owner_id === uid || (ADMIN_MANAGES_MEMBERS && myRole === "admin"), 403, "只有主揪和共同主揪可以加成員");
    need(Array.isArray(p.userIds) && (p.userIds as unknown[]).length <= 100, 400, "格式錯誤");
    const ids = [...new Set((p.userIds as unknown[]).map((x) => str(x, 40, true)!))];
    if (!ids.length) return { added: 0 };
    // Only people the owner already shares a group with can be added directly.
    const ok = await sql`
      select distinct other.user_id from voting.group_members mine
      join voting.groups og on og.id = mine.group_id and og.archived_at is null
      join voting.group_members other on other.group_id = mine.group_id
      where mine.user_id = ${uid} and mine.role in ('owner', 'admin') and other.user_id in ${sql(ids)}`;
    need(ok.length === ids.length, 400, "有成員不能直接加入，請改用邀請連結");
    for (const o of ok) {
      await sql`insert into voting.group_members (group_id, user_id) values (${r[0].id}, ${o.user_id}) on conflict do nothing`;
    }
    return { added: ok.length };
  },

  async removeMember(p, uid) {
    need(uid, 401, "請先登入");
    const code = str(p.code, 20, true)!;
    const r = await sql`select id, owner_id from voting.groups where invite_code = ${code} and archived_at is null`;
    need(r.length, 404, "找不到這個群組");
    const myRole = await membership(r[0].id, uid!);
    const owner = r[0].owner_id === uid;
    need(owner || (ADMIN_MANAGES_MEMBERS && myRole === "admin"), 403, "只有主揪和共同主揪可以移除成員");
    const target = str(p.userId, 40, true)!;
    need(target !== uid, 400, "不能移除自己");
    const targetRole = await membership(r[0].id, target);
    need(owner || targetRole === "member", 403, "共同主揪只能移除一般成員");
    const d = await sql`delete from voting.group_members where group_id = ${r[0].id} and user_id = ${target} returning 1`;
    need(d.length, 404, "這個人已經不在群組裡");
    return { ok: true };
  },

  async setGroupSettings(p, uid) {
    need(uid, 401, "請先登入");
    const code = str(p.code, 20, true)!;
    const policy = str(p.createPolicy, 10, true)!;
    need(policy === "all" || policy === "admins", 400, "格式錯誤");
    const r = await sql`
      update voting.groups set create_policy = ${policy}
      where invite_code = ${code} and owner_id = ${uid} and archived_at is null returning 1`;
    need(r.length, 403, "只有建立群組的主揪可以改權限");
    return { ok: true };
  },

  async setMemberRole(p, uid) {
    need(uid, 401, "請先登入");
    const code = str(p.code, 20, true)!;
    const role = str(p.role, 10, true)!;
    need(role === "admin" || role === "member", 400, "格式錯誤");
    const r = await sql`select id, owner_id from voting.groups where invite_code = ${code} and archived_at is null`;
    need(r.length, 404, "找不到這個群組");
    need(r[0].owner_id === uid, 403, "只有建立群組的主揪可以指派共同主揪");
    const target = str(p.userId, 40, true)!;
    need(target !== uid, 400, "不能改自己的角色");
    const u = await sql`
      update voting.group_members set role = ${role}
      where group_id = ${r[0].id} and user_id = ${target} and role <> 'owner' returning 1`;
    need(u.length, 404, "這個人不在群組裡");
    return { ok: true };
  },

  async archiveGroup(p, uid) {
    need(uid, 401, "請先登入");
    const code = str(p.code, 20, true)!;
    const r = await sql`select id, name, owner_id from voting.groups where invite_code = ${code} and archived_at is null`;
    need(r.length, 404, "找不到這個群組");
    need(r[0].owner_id === uid, 403, "只有建立群組的主揪可以刪除");
    need(str(p.confirmName, 60, true) === r[0].name, 400, "群組名稱不符，沒有刪除");
    await sql`update voting.groups set archived_at = now() where id = ${r[0].id}`;
    return { ok: true };
  },

  async restoreGroup(p, uid) {
    need(uid, 401, "請先登入");
    const code = str(p.code, 20, true)!;
    const r = await sql`
      update voting.groups set archived_at = null
      where invite_code = ${code} and owner_id = ${uid} and archived_at is not null returning 1`;
    need(r.length, 404, "找不到可以復原的群組");
    return { ok: true };
  },

  async leaveGroup(p, uid) {
    need(uid, 401, "請先登入");
    const code = str(p.code, 20, true)!;
    const r = await sql`select id, owner_id from voting.groups where invite_code = ${code}`;
    need(r.length, 404, "找不到這個群組");
    need(r[0].owner_id !== uid, 400, "建立群組的主揪不能退出，可以改用刪除群組");
    await sql`delete from voting.group_members where group_id = ${r[0].id} and user_id = ${uid}`;
    return { ok: true };
  },

  async createEvent(p, uid) {
    need(uid, 401, "請先登入");
    const groupId = str(p.groupId, 40, true)!;
    const perm = await canCreateIn(groupId, uid!);
    need(perm.ok, 403, perm.msg);
    const title = str(p.title, 80, true)!;
    const deadline = time(p.voteDeadline, true)!;
    need(Date.parse(deadline) > Date.now(), 400, "截止時間必須在未來");
    const startsAt = time(p.startsAt);
    const pay = payment(p);
    let fromPoll: string | null = null;
    const pollSlug = str(p.fromPoll, 20);
    if (pollSlug) {
      const poll = await loadPoll(pollSlug);
      need(poll.group_id === groupId, 400, "日期投票和活動要在同一個群組");
      fromPoll = poll.id;
    }
    const [e] = await sql`
      insert into voting.events (group_id, creator_id, slug, title, description, location, starts_at, vote_deadline, allow_maybe, template_of,
                                 fee_amount, bank_code, bank_label, bank_account, from_poll, capacity)
      values (${groupId}, ${uid}, ${randomCode(8)}, ${title}, ${str(p.description, 1000)}, ${str(p.location, 120)},
              ${startsAt}, ${deadline}, ${p.allowMaybe === true},
              ${str(p.templateOf, 40)}, ${pay.fee}, ${pay.code}, ${pay.label}, ${pay.account}, ${fromPoll}, ${capacity(p.capacity)})
      returning slug`;
    return { slug: e.slug };
  },

  async event(p, uid) {
    need(uid, 401, "請先登入");
    const ev = await loadEvent(str(p.slug, 20, true)!);
    const role = await membership(ev.group_id, uid!);
    const manage = await canManage(ev, uid!);
    const votes = await sql`
      select v.user_id, u.display_name, u.avatar_url, v.choice, v.plus_count, v.note, v.updated_at, (v.user_id = ${uid}) as is_me,
             v.pay_last5, v.pay_reported_at, v.pay_confirmed
      from voting.votes v join voting.users u on u.id = v.user_id
      where v.event_id = ${ev.id} order by v.updated_at`;
    const mine = votes.find((v) => v.is_me) ?? null;
    // Only the organizer sees everyone's payment codes and user ids.
    const shown = manage
      ? votes
      : votes.map((v) => ({ ...v, user_id: undefined, pay_last5: v.is_me ? v.pay_last5 : undefined }));
    const seesBank = manage || mine?.choice === "yes";
    const counts = { yes: 0, no: 0, maybe: 0, plus: 0 };
    for (const v of votes) {
      counts[v.choice as "yes" | "no" | "maybe"]++;
      if (v.choice === "yes") counts.plus += v.plus_count;
    }
    let notVoted: unknown[] = [];
    if (manage) {
      notVoted = await sql`
        select u.display_name from voting.group_members m join voting.users u on u.id = m.user_id
        where m.group_id = ${ev.group_id}
          and not exists (select 1 from voting.votes v where v.event_id = ${ev.id} and v.user_id = m.user_id)
        order by u.display_name`;
    }
    return {
      event: {
        id: ev.id, slug: ev.slug, title: ev.title, description: ev.description, location: ev.location,
        starts_at: ev.starts_at, vote_deadline: ev.vote_deadline, cancelled: ev.cancelled, is_open: ev.is_open,
        allow_maybe: ev.allow_maybe, group_id: ev.group_id, group_name: ev.group_name,
        group_code: role ? ev.group_code : null, creator_name: ev.creator_name,
        fee_amount: ev.fee_amount,
        bank_code: seesBank ? ev.bank_code : null,
        bank_label: seesBank ? ev.bank_label : null,
        bank_account: seesBank ? ev.bank_account : null,
        has_bank: !!ev.bank_account,
        capacity: ev.capacity,
        seats_taken: counts.yes + counts.plus,
        is_full: ev.capacity != null && counts.yes + counts.plus >= ev.capacity,
      },
      files: await eventFiles(ev.id),
      isMember: !!role,
      canManage: manage,
      counts,
      mine,
      // Names are shown to group members; anyone with the link becomes a member when they vote.
      votes: role ? shown : [],
      notVoted,
    };
  },

  async vote(p, uid) {
    need(uid, 401, "請先登入");
    const ev = await loadEvent(str(p.slug, 20, true)!);
    const choice = str(p.choice, 10, true)!;
    need(["yes", "no"].includes(choice) || (choice === "maybe" && ev.allow_maybe), 400, "無效的選項");
    need(ev.is_open, 409, "投票已截止");
    const note = str(p.note, 100);
    try {
      await sql.begin(async (tx) => {
        await tx`insert into voting.group_members (group_id, user_id) values (${ev.group_id}, ${uid}) on conflict do nothing`;
        await tx`
          insert into voting.votes (event_id, user_id, choice, note)
          values (${ev.id}, ${uid}, ${choice}, ${note})
          on conflict (event_id, user_id) do update set choice = excluded.choice, note = excluded.note`;
      });
    } catch (e) {
      if (String((e as Error).message).includes("VOTING_CLOSED")) throw new HttpError(409, "投票已截止");
      if (String((e as Error).message).includes("EVENT_FULL")) throw new HttpError(409, "名額已滿，沒辦法再報名參加");
      throw e;
    }
    await notifyOrganizer(ev, uid!, choice, note);
    return { ok: true };
  },

  async reportPayment(p, uid) {
    need(uid, 401, "請先登入");
    const ev = await loadEvent(str(p.slug, 20, true)!);
    need(ev.bank_account, 400, "這個活動沒有開放轉帳");
    const last5 = str(p.last5, 5, true)!;
    need(/^[0-9]{5}$/.test(last5), 400, "請輸入 5 位數字");
    const r = await sql`
      update voting.votes set pay_last5 = ${last5}, pay_reported_at = now(), pay_confirmed = false, pay_confirmed_at = null
      where event_id = ${ev.id} and user_id = ${uid} and choice = 'yes' returning 1`;
    need(r.length, 400, "要先回覆「參加」才能回報轉帳");
    return { ok: true };
  },

  async confirmPayment(p, uid) {
    need(uid, 401, "請先登入");
    const ev = await loadEvent(str(p.slug, 20, true)!);
    need(await canManage(ev, uid!), 403, "只有主揪可以確認收款");
    const target = str(p.userId, 40, true)!;
    const ok = p.confirmed !== false;
    const r = await sql`
      update voting.votes set pay_confirmed = ${ok}, pay_confirmed_at = case when ${ok} then now() else null end
      where event_id = ${ev.id} and user_id = ${target} returning 1`;
    need(r.length, 404, "找不到這筆回覆");
    return { ok: true };
  },

  async createPoll(p, uid) {
    need(uid, 401, "請先登入");
    const groupId = str(p.groupId, 40, true)!;
    const perm = await canCreateIn(groupId, uid!);
    need(perm.ok, 403, perm.msg);
    const title = str(p.title, 80, true)!;
    const deadline = time(p.deadline);
    need(!deadline || Date.parse(deadline) > Date.now(), 400, "截止時間必須在未來");
    need(Array.isArray(p.options), 400, "請加入候選日期");
    const opts = [...new Set((p.options as unknown[]).map((o) => time(o, true)!))];
    need(opts.length >= 2 && opts.length <= 20, 400, "候選日期要 2 到 20 個");
    return await sql.begin(async (tx) => {
      const [poll] = await tx`
        insert into voting.date_polls (group_id, creator_id, slug, title, description, location, deadline)
        values (${groupId}, ${uid}, ${randomCode(8)}, ${title}, ${str(p.description, 1000)}, ${str(p.location, 120)}, ${deadline})
        returning id, slug`;
      for (const o of opts) {
        await tx`insert into voting.date_options (poll_id, starts_at) values (${poll.id}, ${o})`;
      }
      return { slug: poll.slug };
    });
  },

  async updatePoll(p, uid) {
    need(uid, 401, "請先登入");
    const poll = await loadPoll(str(p.slug, 20, true)!);
    need(await canManage(poll, uid!), 403, "只有主揪可以修改");
    const title = str(p.title, 80, true)!;
    const deadline = time(p.deadline);
    need(Array.isArray(p.options), 400, "請加入候選日期");
    const wanted = [...new Set((p.options as unknown[]).map((o) => Date.parse(time(o, true)!)))];
    need(wanted.length >= 2 && wanted.length <= 20, 400, "候選日期要 2 到 20 個");
    await sql.begin(async (tx) => {
      await tx`
        update voting.date_polls set title = ${title}, description = ${str(p.description, 1000)},
          location = ${str(p.location, 120)}, deadline = ${deadline}
        where id = ${poll.id}`;
      const current = await tx`select id, starts_at from voting.date_options where poll_id = ${poll.id}`;
      const have = new Map(current.map((o) => [new Date(o.starts_at).getTime(), o.id as string]));
      for (const [t, id] of have) {
        if (!wanted.includes(t)) await tx`delete from voting.date_options where id = ${id}`;
      }
      for (const t of wanted) {
        if (!have.has(t)) {
          await tx`insert into voting.date_options (poll_id, starts_at) values (${poll.id}, ${new Date(t).toISOString()})`;
        }
      }
    });
    return { ok: true };
  },

  async poll(p, uid) {
    need(uid, 401, "請先登入");
    const poll = await loadPoll(str(p.slug, 20, true)!);
    const role = await membership(poll.group_id, uid!);
    const manage = await canManage(poll, uid!);
    const options = await sql`
      select o.id, o.starts_at,
             coalesce(json_agg(json_build_object('name', u.display_name, 'avatar', u.avatar_url)
                      order by dv.created_at) filter (where u.id is not null), '[]') as voters,
             bool_or(dv.user_id = ${uid}) as mine,
             (select e.slug from voting.events e where e.from_poll = o.poll_id and e.starts_at = o.starts_at
              order by e.created_at desc limit 1) as event_slug
      from voting.date_options o
      left join voting.date_votes dv on dv.option_id = o.id
      left join voting.users u on u.id = dv.user_id
      where o.poll_id = ${poll.id}
      group by o.id order by o.starts_at`;
    const [vc] = await sql`
      select count(distinct dv.user_id)::int as n from voting.date_votes dv
      join voting.date_options o on o.id = dv.option_id where o.poll_id = ${poll.id}`;
    return {
      poll: {
        slug: poll.slug, title: poll.title, description: poll.description, location: poll.location,
        deadline: poll.deadline, closed: poll.closed, is_open: poll.is_open, group_id: poll.group_id,
        group_name: poll.group_name, group_code: role ? poll.group_code : null, creator_name: poll.creator_name,
      },
      isMember: !!role,
      canManage: manage,
      voterCount: vc.n,
      options: options.map((o) => ({
        id: o.id, starts_at: o.starts_at, count: o.voters.length, mine: !!o.mine, event_slug: o.event_slug,
        voters: role ? o.voters : [],
      })),
    };
  },

  async pollVote(p, uid) {
    need(uid, 401, "請先登入");
    const poll = await loadPoll(str(p.slug, 20, true)!);
    need(poll.is_open, 409, "這個日期投票已截止");
    need(Array.isArray(p.optionIds), 400, "格式錯誤");
    const ids = [...new Set((p.optionIds as unknown[]).map((x) => str(x, 40, true)!))];
    await sql.begin(async (tx) => {
      await tx`insert into voting.group_members (group_id, user_id) values (${poll.group_id}, ${uid}) on conflict do nothing`;
      await tx`
        delete from voting.date_votes where user_id = ${uid}
          and option_id in (select id from voting.date_options where poll_id = ${poll.id})`;
      if (ids.length) {
        const valid = await tx`select id from voting.date_options where poll_id = ${poll.id} and id in ${tx(ids)}`;
        need(valid.length === ids.length, 400, "有無效的日期");
        for (const v of valid) {
          await tx`insert into voting.date_votes (option_id, user_id) values (${v.id}, ${uid})`;
        }
      }
    });
    return { ok: true };
  },

  async setPollClosed(p, uid) {
    need(uid, 401, "請先登入");
    const poll = await loadPoll(str(p.slug, 20, true)!);
    need(await canManage(poll, uid!), 403, "只有主揪可以截止");
    await sql`update voting.date_polls set closed = ${p.closed === true} where id = ${poll.id}`;
    return { ok: true };
  },

  async deletePoll(p, uid) {
    need(uid, 401, "請先登入");
    const poll = await loadPoll(str(p.slug, 20, true)!);
    need(await canManage(poll, uid!), 403, "只有主揪可以刪除");
    await sql`delete from voting.date_polls where id = ${poll.id}`;
    return { ok: true };
  },

  async updateEvent(p, uid) {
    need(uid, 401, "請先登入");
    const ev = await loadEvent(str(p.slug, 20, true)!);
    need(await canManage(ev, uid!), 403, "只有主揪可以修改");
    const title = str(p.title, 80, true)!;
    const deadline = time(p.voteDeadline, true)!;
    const pay = payment(p);
    await sql`
      update voting.events set title = ${title}, description = ${str(p.description, 1000)},
        location = ${str(p.location, 120)}, starts_at = ${time(p.startsAt)}, vote_deadline = ${deadline},
        allow_maybe = ${p.allowMaybe === true}, capacity = ${capacity(p.capacity)},
        fee_amount = ${pay.fee}, bank_code = ${pay.code}, bank_label = ${pay.label}, bank_account = ${pay.account}
      where id = ${ev.id}`;
    return { ok: true };
  },

  // Step 1 of an upload: organizer asks for a one-time upload URL, then PUTs the file straight to storage.
  async fileUploadUrl(p, uid) {
    need(uid, 401, "請先登入");
    const ev = await loadEvent(str(p.slug, 20, true)!);
    need(await canManage(ev, uid!), 403, "只有主揪可以上傳");
    const kind = str(p.kind, 20, true)!;
    need(kind === "cover" || kind === "attachment", 400, "格式錯誤");
    const size = Number(p.size);
    need(Number.isFinite(size) && size > 0 && size <= MAX_FILE, 400, "檔案不能超過 10MB");
    if (kind === "cover") need(String(p.mime ?? "").startsWith("image/"), 400, "主視覺要是圖片");
    if (kind === "attachment") {
      const [c] = await sql`select count(*)::int as n from voting.event_files where event_id = ${ev.id} and kind = 'attachment'`;
      need(c.n < MAX_ATTACHMENTS, 400, `附件最多 ${MAX_ATTACHMENTS} 個`);
    }
    const name = str(p.name, 200, true)!;
    const ext = (name.match(/\.[A-Za-z0-9]{1,8}$/)?.[0] ?? "").toLowerCase();
    const path = `${ev.id}/${kind}-${randomCode(12)}${ext}`;
    const { data, error } = await storage.createSignedUploadUrl(path);
    need(!error && data, 500, "沒辦法建立上傳連結");
    return { path, uploadUrl: data!.signedUrl };
  },

  // Step 2: record the uploaded file on the event.
  async fileAttach(p, uid) {
    need(uid, 401, "請先登入");
    const ev = await loadEvent(str(p.slug, 20, true)!);
    need(await canManage(ev, uid!), 403, "只有主揪可以上傳");
    const kind = str(p.kind, 20, true)!;
    need(kind === "cover" || kind === "attachment", 400, "格式錯誤");
    const path = str(p.path, 200, true)!;
    need(path.startsWith(`${ev.id}/${kind}-`), 400, "格式錯誤");
    const obj = await sql`select metadata from storage.objects where bucket_id = ${BUCKET} and name = ${path}`;
    need(obj.length, 400, "檔案還沒上傳完成");
    const size = Number(obj[0].metadata?.size ?? 0);
    const mime = (obj[0].metadata?.mimetype as string | undefined) ?? str(p.mime, 100);
    let old: string[] = [];
    if (kind === "cover") {
      const prev = await sql`delete from voting.event_files where event_id = ${ev.id} and kind = 'cover' returning path`;
      old = prev.map((r) => r.path as string);
    }
    await sql`
      insert into voting.event_files (event_id, kind, path, name, mime, size)
      values (${ev.id}, ${kind}, ${path}, ${str(p.name, 200, true)}, ${mime}, ${size})`;
    await removeObjects(old);
    return { ok: true };
  },

  async fileDelete(p, uid) {
    need(uid, 401, "請先登入");
    const ev = await loadEvent(str(p.slug, 20, true)!);
    need(await canManage(ev, uid!), 403, "只有主揪可以刪除檔案");
    const r = await sql`
      delete from voting.event_files where id = ${str(p.id, 40, true)} and event_id = ${ev.id} returning path`;
    need(r.length, 404, "找不到這個檔案");
    await removeObjects([r[0].path as string]);
    return { ok: true };
  },

  async closeNow(p, uid) {
    need(uid, 401, "請先登入");
    const ev = await loadEvent(str(p.slug, 20, true)!);
    need(await canManage(ev, uid!), 403, "只有主揪可以截止");
    await sql`update voting.events set vote_deadline = least(vote_deadline, now()) where id = ${ev.id}`;
    return { ok: true };
  },

  async setCancelled(p, uid) {
    need(uid, 401, "請先登入");
    const ev = await loadEvent(str(p.slug, 20, true)!);
    need(await canManage(ev, uid!), 403, "只有主揪可以取消活動");
    await sql`update voting.events set cancelled = ${p.cancelled === true} where id = ${ev.id}`;
    return { ok: true };
  },

  async deleteEvent(p, uid) {
    need(uid, 401, "請先登入");
    const ev = await loadEvent(str(p.slug, 20, true)!);
    need(await canManage(ev, uid!), 403, "只有主揪可以刪除");
    const files = await sql`select path from voting.event_files where event_id = ${ev.id}`;
    await removeObjects(files.map((r) => r.path as string));
    await sql`delete from voting.events where id = ${ev.id}`;
    return { ok: true };
  },
};

Deno.serve(async (req) => {
  const headers = { ...cors(req), "Content-Type": "application/json; charset=utf-8" };
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "POST only" }), { status: 405, headers });
  try {
    const body = await req.json().catch(() => ({}));
    const action = actions[body?.action];
    need(action, 400, "未知的操作");
    const auth = req.headers.get("x-session") ?? "";
    const uid = await verifySession(auth || null);
    if (uid) {
      const exists = await sql`select 1 from voting.users where id = ${uid}`;
      if (!exists.length) throw new HttpError(401, "請重新登入");
    }
    const result = await action(body, uid);
    return new Response(JSON.stringify(result), { headers });
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    const msg = e instanceof HttpError ? e.message : "伺服器錯誤，請稍後再試";
    return new Response(JSON.stringify({ error: msg }), { status, headers });
  }
});
