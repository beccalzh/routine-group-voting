// 揪團投票 — single-page app (no build step). Routes use query params so LIFF links work:
//   ?             我的活動台
//   ?e=<slug>     活動投票頁        ?e=<slug>&manage=1  活動管理
//   ?g=<code>     群組頁 / 加入群組  ?new=1[&group=<id>][&from=<slug>]  建立活動
(() => {
  "use strict";
  const CFG = window.APP_CONFIG || {};
  const $app = document.getElementById("app");
  const TOKEN_KEY = "rgv_session";
  let me = null;

  // ---------- helpers ----------
  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const params = () => new URLSearchParams(location.search);
  const fmt = (iso) => {
    if (!iso) return "";
    const d = new Date(iso);
    const w = "日一二三四五六"[d.getDay()];
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getMonth() + 1}/${d.getDate()}（${w}）${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const toLocalInput = (iso) => {
    if (!iso) return "";
    const d = new Date(iso);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const fromLocalInput = (v) => (v ? new Date(v).toISOString() : null);
  function left(iso) {
    const ms = new Date(iso) - Date.now();
    if (ms <= 0) return { text: "已截止", soon: false };
    const m = Math.floor(ms / 60000), h = Math.floor(m / 60), d = Math.floor(h / 24);
    const text = d >= 1 ? `剩 ${d} 天 ${h % 24} 小時` : h >= 1 ? `剩 ${h} 小時 ${m % 60} 分` : `剩 ${m} 分鐘`;
    return { text: `${text}截止`, soon: ms < 24 * 3600e3 };
  }
  const choiceLabel = { yes: "參加", no: "不參加", maybe: "可能" };
  function toast(msg) {
    const t = document.getElementById("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => (t.hidden = true), 2400);
  }
  function go(search) {
    history.pushState(null, "", location.pathname + (search ? "?" + search : ""));
    route();
  }
  document.addEventListener("click", (e) => {
    const a = e.target.closest("a[data-nav]");
    if (!a) return;
    e.preventDefault();
    go(a.getAttribute("data-nav"));
  });
  window.addEventListener("popstate", route);

  const shareUrl = (q) =>
    CFG.LIFF_ID ? `https://liff.line.me/${CFG.LIFF_ID}?${q}` : `${location.origin}${location.pathname}?${q}`;

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast("已複製連結");
    } catch {
      prompt("複製這個連結：", text);
    }
  }

  // ---------- API ----------
  async function api(action, data = {}) {
    const res = await fetch(CFG.API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-session": localStorage.getItem(TOKEN_KEY) || "" },
      body: JSON.stringify({ action, ...data }),
    });
    const body = await res.json().catch(() => ({ error: "連線失敗" }));
    if (res.status === 401 && action !== "login") {
      localStorage.removeItem(TOKEN_KEY);
      await login(true);
      throw new Error("請重新登入");
    }
    if (!res.ok) throw new Error(body.error || "發生錯誤");
    return body;
  }

  // ---------- deep links ----------
  // A shared link (https://liff.line.me/<LIFF_ID>?e=<slug>) can arrive as ?liff.state=... and
  // the LINE login round trip can drop the query. Remember the page the person was opening and
  // send them back there after login.
  const ROUTE_KEY = "rgv_pending_route";
  const ROUTE_PARAMS = ["e", "g", "new", "manage", "group", "from", "tab"];
  function routeQuery(search) {
    const src = new URLSearchParams(search);
    const out = new URLSearchParams();
    for (const k of ROUTE_PARAMS) if (src.has(k)) out.set(k, src.get(k));
    return out.toString();
  }
  function stateQuery() {
    const st = params().get("liff.state");
    if (!st) return "";
    const q = st.includes("?") ? st.slice(st.indexOf("?") + 1) : st.replace(/^\//, "");
    return routeQuery(q);
  }
  function rememberRoute(q) {
    if (q) localStorage.setItem(ROUTE_KEY, JSON.stringify({ q, t: Date.now() }));
  }
  function restoreRoute() {
    const current = routeQuery(location.search);
    let q = current || stateQuery();
    if (!q) {
      try {
        const saved = JSON.parse(localStorage.getItem(ROUTE_KEY) || "null");
        if (saved && Date.now() - saved.t < 15 * 60e3) q = saved.q;
      } catch { /* ignore */ }
    }
    localStorage.removeItem(ROUTE_KEY);
    if (q !== routeQuery(location.search) || location.search.includes("liff.") || location.search.includes("code=")) {
      history.replaceState(null, "", location.pathname + (q ? "?" + q : ""));
    }
  }
  function lineLogin() {
    rememberRoute(routeQuery(location.search) || stateQuery());
    liff.login({ redirectUri: location.origin + location.pathname });
  }

  // ---------- auth ----------
  async function login(force = false) {
    if (!force && localStorage.getItem(TOKEN_KEY)) return true;
    if (!window.liff || !CFG.LIFF_ID) return false;
    if (!liff.isLoggedIn()) {
      lineLogin();
      return false; // page navigates away
    }
    const idToken = liff.getIDToken();
    if (!idToken) {
      liff.logout();
      lineLogin();
      return false;
    }
    try {
      const r = await api("login", { idToken });
      localStorage.setItem(TOKEN_KEY, r.token);
      me = r.user;
      return true;
    } catch (e) {
      // ID token expired: get a fresh one
      liff.logout();
      lineLogin();
      return false;
    }
  }

  function renderWho() {
    const el = document.getElementById("who");
    if (!me) return (el.innerHTML = "");
    el.innerHTML = `${me.avatar_url ? `<img src="${esc(me.avatar_url)}" alt="">` : ""}<span>${esc(me.display_name)}</span>`;
  }

  function renderLogin() {
    const oa = CFG.LINE_OA_ID ? `https://line.me/R/ti/p/${encodeURIComponent(CFG.LINE_OA_ID)}` : "";
    $app.innerHTML = `
      <div class="hero">
        <h1>揪團投票</h1>
        <p class="muted">主揪開活動，大家按「參加 / 不參加」，截止自動結算。</p>
      </div>
      <div class="stack">
        ${CFG.LIFF_ID ? `<button class="btn line" id="loginBtn">用 LINE 登入</button>` :
          `<div class="notice">網站還沒設定 LINE 登入（config.js 的 LIFF_ID）。</div>`}
        ${oa ? `<a class="btn ghost" href="${oa}">加官方帳號好友，接收截止提醒</a>` : ""}
      </div>`;
    const b = document.getElementById("loginBtn");
    if (b) b.onclick = () => lineLogin();
  }

  // ---------- pages ----------
  async function pageDashboard() {
    const data = await api("me");
    me = data.user;
    renderWho();
    const tab = params().get("tab") || "open";
    const lists = {
      open: data.events.filter((e) => e.is_open),
      closed: data.events.filter((e) => !e.is_open).reverse(),
      mine: data.events.filter((e) => e.is_mine),
    };
    const list = lists[tab] || lists.open;
    const card = (e) => {
      const l = left(e.vote_deadline);
      const status = e.cancelled
        ? `<span class="pill closed">已取消</span>`
        : e.my_choice
        ? `<span class="pill ${e.my_choice}">${choiceLabel[e.my_choice]}</span>`
        : e.is_open
        ? `<span class="pill todo">還沒投票</span>`
        : `<span class="pill closed">未投票</span>`;
      return `<a class="card" href="?e=${esc(e.slug)}" data-nav="e=${esc(e.slug)}">
        <div class="row"><span class="title">${esc(e.title)}</span>${status}</div>
        <div class="muted small">${esc(e.group_name)}${e.starts_at ? ` · ${fmt(e.starts_at)}` : ""}${e.location ? ` · ${esc(e.location)}` : ""}</div>
        <div class="row small" style="margin-top:6px">
          <span class="countdown ${e.is_open && l.soon ? "soon" : ""}">${e.is_open ? l.text : `${fmt(e.vote_deadline)} 截止`}</span>
          <span class="muted">${e.yes_count + e.plus_total} 人參加</span>
        </div></a>`;
    };
    $app.innerHTML = `
      <div class="row"><h1>我的活動台</h1><a class="btn small" href="?new=1" data-nav="new=1">＋ 開活動</a></div>
      ${me.line_friend ? "" : CFG.LINE_OA_ID ? `<div class="notice">加 <a href="https://line.me/R/ti/p/${encodeURIComponent(CFG.LINE_OA_ID)}">官方帳號</a> 好友，截止前才收得到提醒。</div>` : ""}
      <div class="tabs">
        ${[["open", "進行中"], ["closed", "已截止"], ["mine", "我主揪的"]]
          .map(([k, v]) => `<button class="tab ${k === tab ? "on" : ""}" data-tab="${k}">${v}（${lists[k].length}）</button>`)
          .join("")}
      </div>
      ${list.length ? list.map(card).join("") : `<div class="empty">目前沒有活動</div>`}
      <h2>我的群組</h2>
      ${data.groups.length
        ? data.groups.map((g) => `<a class="card" href="?g=${esc(g.invite_code)}" data-nav="g=${esc(g.invite_code)}">
            <div class="row"><span class="title">${esc(g.name)}</span><span class="muted small">${g.member_count} 人</span></div></a>`).join("")
        : `<div class="empty">還沒有群組，開活動時可以順便建立。</div>`}`;
    $app.querySelectorAll("[data-tab]").forEach((b) => (b.onclick = () => go(`tab=${b.dataset.tab}`)));
  }

  async function pageEvent(slug) {
    const d = await api("event", { slug });
    const e = d.event;
    document.title = `${e.title}｜揪團投票`;
    const l = left(e.vote_deadline);
    const mine = d.mine?.choice;
    const opts = ["yes", "no"].concat(e.allow_maybe ? ["maybe"] : []);
    const yesList = d.votes.filter((v) => v.choice === "yes");
    const others = d.votes.filter((v) => v.choice !== "yes");
    const person = (v) => `<li>${v.avatar_url ? `<img src="${esc(v.avatar_url)}" alt="">` : `<span class="avatar"></span>`}
      <div><div>${esc(v.display_name)}${v.is_me ? "（我）" : ""}${v.plus_count ? ` +${v.plus_count}` : ""}</div>
      ${v.note ? `<div class="note">${esc(v.note)}</div>` : ""}</div>
      ${v.choice !== "yes" ? `<span class="pill ${v.choice}" style="margin-left:auto">${choiceLabel[v.choice]}</span>` : ""}</li>`;
    $app.innerHTML = `
      <div class="card">
        <div class="muted small">${esc(e.group_name)} · 主揪 ${esc(e.creator_name)}</div>
        <h1>${esc(e.title)}</h1>
        ${e.cancelled ? `<div class="notice">這個活動已取消</div>` : ""}
        ${e.starts_at ? `<div>🗓 ${fmt(e.starts_at)}</div>` : ""}
        ${e.location ? `<div>📍 ${esc(e.location)}</div>` : ""}
        ${e.description ? `<p style="white-space:pre-wrap">${esc(e.description)}</p>` : ""}
        <div class="countdown ${e.is_open && l.soon ? "soon" : ""}">${e.is_open ? `${l.text}（${fmt(e.vote_deadline)}）` : `投票已於 ${fmt(e.vote_deadline)} 截止`}</div>
      </div>
      <div class="card">
        <div class="title">${e.is_open ? (mine ? "你的選擇（截止前都能改）" : "你會參加嗎？") : "你的選擇"}</div>
        <div class="vote-buttons ${opts.length === 3 ? "three" : ""}">
          ${opts.map((c) => `<button class="vote-btn ${c} ${mine === c ? "on" : ""}" data-choice="${c}" ${e.is_open ? "" : "disabled"}>${choiceLabel[c]}</button>`).join("")}
        </div>
        ${e.is_open ? `<input id="note" maxlength="100" placeholder="留言給主揪（選填），例如：會晚 30 分到" value="${esc(d.mine?.note || "")}">
        <button class="btn line" id="submitBtn" style="margin-top:10px" ${mine ? "" : "disabled"}>${mine ? "更新回覆" : "送出"}</button>
        <div class="muted small" style="margin-top:6px">送出後主揪會收到 LINE 通知</div>` : (d.mine?.note ? `<div class="muted small">留言：${esc(d.mine.note)}</div>` : "")}
      </div>
      <div class="card">
        <div class="stats">
          <div class="stat"><b>${d.counts.yes + d.counts.plus}</b><span class="muted small">參加</span></div>
          <div class="stat"><b>${d.counts.no}</b><span class="muted small">不參加</span></div>
          ${e.allow_maybe ? `<div class="stat"><b>${d.counts.maybe}</b><span class="muted small">可能</span></div>` : ""}
        </div>
        ${d.isMember
          ? `${yesList.length ? `<ul class="people">${yesList.map(person).join("")}</ul>` : `<div class="muted small">還沒有人報名</div>`}
             ${others.length ? `<h2>其他回覆</h2><ul class="people">${others.map(person).join("")}</ul>` : ""}`
          : `<div class="muted small">投票後就會加入「${esc(e.group_name)}」，可以看到完整名單。</div>`}
      </div>
      <div class="stack">
        <button class="btn ghost" id="shareBtn">複製活動連結，貼到群組</button>
        ${d.canManage ? `<a class="btn ghost" href="?e=${esc(e.slug)}&manage=1" data-nav="e=${esc(e.slug)}&manage=1">主揪管理</a>` : ""}
        <a class="btn ghost" href="./" data-nav="">回我的活動台</a>
      </div>`;
    let picked = mine || null;
    const submit = document.getElementById("submitBtn");
    $app.querySelectorAll("[data-choice]").forEach((b) => {
      b.onclick = () => {
        picked = b.dataset.choice;
        $app.querySelectorAll("[data-choice]").forEach((x) => x.classList.toggle("on", x === b));
        if (submit) submit.disabled = false;
      };
    });
    if (submit) submit.onclick = async () => {
      if (!picked) return toast("請先選擇參加或不參加");
      submit.disabled = true;
      submit.textContent = "送出中…";
      try {
        await api("vote", { slug, choice: picked, note: document.getElementById("note")?.value || null });
        toast(`已送出：${choiceLabel[picked]}`);
        await pageEvent(slug);
      } catch (err) {
        toast(err.message);
        submit.disabled = false;
        submit.textContent = mine ? "更新回覆" : "送出";
      }
    };
    document.getElementById("shareBtn").onclick = () =>
      copy(`【${e.title}】${e.starts_at ? fmt(e.starts_at) + " " : ""}\n${fmt(e.vote_deadline)} 前請投票：\n${shareUrl(`e=${e.slug}`)}`);
  }

  function eventForm(e = {}, groups = [], groupId = "") {
    const defaultDeadline = new Date(Date.now() + 3 * 864e5);
    defaultDeadline.setHours(22, 0, 0, 0);
    return `
      ${groups.length ? `<label>群組</label>
        <select id="f_group">
          ${groups.map((g) => `<option value="${esc(g.id)}" ${g.id === groupId ? "selected" : ""}>${esc(g.name)}</option>`).join("")}
          <option value="__new">＋ 建立新群組…</option>
        </select>
        <input id="f_newgroup" placeholder="新群組名稱，例如：週三羽球團" maxlength="60" hidden>` : ""}
      <label>活動名稱 *</label>
      <input id="f_title" maxlength="80" required value="${esc(e.title || "")}" placeholder="例如：12/10 週三羽球">
      <label>活動時間</label>
      <input id="f_starts" type="datetime-local" value="${esc(toLocalInput(e.starts_at))}">
      <label>地點</label>
      <input id="f_location" maxlength="120" value="${esc(e.location || "")}">
      <label>說明</label>
      <textarea id="f_desc" maxlength="1000">${esc(e.description || "")}</textarea>
      <label>投票截止時間 *</label>
      <input id="f_deadline" type="datetime-local" required value="${esc(toLocalInput(e.vote_deadline || defaultDeadline.toISOString()))}">
      <label class="check"><input type="checkbox" id="f_maybe" ${e.allow_maybe ? "checked" : ""}> 開放「可能」選項</label>`;
  }
  const readForm = () => ({
    title: document.getElementById("f_title").value,
    startsAt: fromLocalInput(document.getElementById("f_starts").value),
    location: document.getElementById("f_location").value,
    description: document.getElementById("f_desc").value,
    voteDeadline: fromLocalInput(document.getElementById("f_deadline").value),
    allowMaybe: document.getElementById("f_maybe").checked,
  });

  async function pageNew() {
    const p = params();
    const data = await api("me");
    me = data.user;
    renderWho();
    let base = {};
    let groupId = p.get("group") || data.groups[0]?.id || "";
    if (p.get("from")) {
      const src = await api("event", { slug: p.get("from") });
      // Copy last event: shift dates by whole weeks so they land in the future
      const shift = (iso) => {
        if (!iso) return null;
        let t = new Date(iso).getTime();
        while (t < Date.now()) t += 7 * 864e5;
        return new Date(t).toISOString();
      };
      base = { ...src.event, starts_at: shift(src.event.starts_at), vote_deadline: shift(src.event.vote_deadline) };
      groupId = src.event.group_id;
    }
    const groups = data.groups.length ? data.groups : [];
    $app.innerHTML = `
      <h1>${p.get("from") ? "複製活動" : "開新活動"}</h1>
      <div class="card">
        ${groups.length ? "" : `<label>群組名稱 *</label><input id="f_newgroup" placeholder="例如：週三羽球團" maxlength="60">`}
        ${eventForm(base, groups, groupId)}
      </div>
      <button class="btn line" id="saveBtn">建立並取得分享連結</button>`;
    const sel = document.getElementById("f_group");
    if (sel) sel.onchange = () => (document.getElementById("f_newgroup").hidden = sel.value !== "__new");
    document.getElementById("saveBtn").onclick = async (ev) => {
      ev.target.disabled = true;
      try {
        let gid = sel ? sel.value : "__new";
        if (gid === "__new") {
          const name = document.getElementById("f_newgroup").value.trim();
          if (!name) throw new Error("請輸入群組名稱");
          gid = (await api("createGroup", { name })).group.id;
        }
        const f = readForm();
        if (!f.title.trim()) throw new Error("請輸入活動名稱");
        if (!f.voteDeadline) throw new Error("請設定投票截止時間");
        const r = await api("createEvent", { groupId: gid, templateOf: base.id || null, ...f });
        toast("活動已建立");
        go(`e=${r.slug}`);
      } catch (err) {
        toast(err.message);
        ev.target.disabled = false;
      }
    };
  }

  async function pageManage(slug) {
    const d = await api("event", { slug });
    const e = d.event;
    if (!d.canManage) return go(`e=${slug}`);
    const yes = d.votes.filter((v) => v.choice === "yes");
    const listText = `【${e.title}】參加名單（${d.counts.yes + d.counts.plus} 人）\n` +
      yes.map((v, i) => `${i + 1}. ${v.display_name}${v.plus_count ? ` +${v.plus_count}` : ""}`).join("\n");
    $app.innerHTML = `
      <h1>主揪管理</h1>
      <div class="card stack">
        <div class="title">分享</div>
        <div class="sharebox"><input readonly value="${esc(shareUrl(`e=${e.slug}`))}"><button class="btn small" id="copyLink">複製</button></div>
        ${e.group_code ? `<div class="muted small">群組邀請連結：</div>
        <div class="sharebox"><input readonly value="${esc(shareUrl(`g=${e.group_code}`))}"><button class="btn small" id="copyGroup">複製</button></div>` : ""}
        <button class="btn ghost" id="copyList">複製參加名單文字</button>
      </div>
      ${d.notVoted.length ? `<div class="card"><div class="title">群組裡還沒投票（${d.notVoted.length}）</div>
        <div class="muted small" style="margin-top:6px">${d.notVoted.map((x) => esc(x.display_name)).join("、")}</div></div>` : ""}
      <div class="card">${eventForm(e)}</div>
      <div class="stack">
        <button class="btn" id="saveBtn">儲存修改</button>
        <button class="btn ghost" id="dupBtn">複製成下一次活動</button>
        ${e.is_open ? `<button class="btn ghost" id="closeBtn">立即截止投票</button>` : ""}
        <button class="btn danger" id="cancelBtn">${e.cancelled ? "恢復活動" : "取消活動"}</button>
        <button class="btn danger" id="delBtn">刪除活動</button>
        <a class="btn ghost" href="?e=${esc(e.slug)}" data-nav="e=${esc(e.slug)}">回活動頁</a>
      </div>`;
    const run = (id, fn) => {
      const b = document.getElementById(id);
      if (b) b.onclick = async () => {
        b.disabled = true;
        try { await fn(); } catch (err) { toast(err.message); } finally { b.disabled = false; }
      };
    };
    document.getElementById("copyLink").onclick = () => copy(shareUrl(`e=${e.slug}`));
    const cg = document.getElementById("copyGroup");
    if (cg) cg.onclick = () => copy(shareUrl(`g=${e.group_code}`));
    document.getElementById("copyList").onclick = () => copy(listText);
    run("saveBtn", async () => { await api("updateEvent", { slug, ...readForm() }); toast("已儲存"); await pageManage(slug); });
    run("dupBtn", async () => go(`new=1&from=${slug}`));
    run("closeBtn", async () => { if (confirm("確定現在就截止投票？")) { await api("closeNow", { slug }); toast("已截止"); await pageManage(slug); } });
    run("cancelBtn", async () => { await api("setCancelled", { slug, cancelled: !e.cancelled }); await pageManage(slug); });
    run("delBtn", async () => { if (confirm("刪除後無法復原，確定刪除？")) { await api("deleteEvent", { slug }); toast("已刪除"); go(""); } });
  }

  async function pageGroup(code) {
    let d = await api("group", { code });
    if (!d.role) {
      $app.innerHTML = `<div class="hero"><h1>${esc(d.group.name)}</h1><p class="muted">你被邀請加入這個群組</p></div>
        <button class="btn line" id="joinBtn">加入群組</button>`;
      document.getElementById("joinBtn").onclick = async () => {
        await api("joinGroup", { code });
        toast("已加入");
        pageGroup(code);
      };
      return;
    }
    $app.innerHTML = `
      <h1>${esc(d.group.name)}</h1>
      <div class="card stack">
        <div class="muted small">邀請連結（貼到 LINE / IG 群組）</div>
        <div class="sharebox"><input readonly value="${esc(shareUrl(`g=${d.group.invite_code}`))}"><button class="btn small" id="copyG">複製</button></div>
        <a class="btn line" href="?new=1&group=${esc(d.group.id)}" data-nav="new=1&group=${esc(d.group.id)}">在這個群組開活動</a>
      </div>
      <h2>活動</h2>
      ${d.events.length ? d.events.map((e) => `<a class="card" href="?e=${esc(e.slug)}" data-nav="e=${esc(e.slug)}">
        <div class="row"><span class="title">${esc(e.title)}</span>${e.is_open ? `<span class="pill yes">進行中</span>` : `<span class="pill closed">已截止</span>`}</div>
        <div class="muted small">${e.starts_at ? fmt(e.starts_at) + " · " : ""}${fmt(e.vote_deadline)} 截止</div></a>`).join("") : `<div class="empty">還沒有活動</div>`}
      <h2>成員（${d.members.length}）</h2>
      <div class="card"><ul class="people">${d.members.map((m) => `<li>${m.avatar_url ? `<img src="${esc(m.avatar_url)}" alt="">` : `<span class="avatar"></span>`}
        <span>${esc(m.display_name)}</span>${m.role !== "member" ? `<span class="pill" style="margin-left:auto">${m.role === "owner" ? "主揪" : "共同主揪"}</span>` : ""}</li>`).join("")}</ul></div>`;
    document.getElementById("copyG").onclick = () => copy(shareUrl(`g=${d.group.invite_code}`));
  }

  // ---------- router ----------
  async function route() {
    const p = params();
    window.scrollTo(0, 0);
    document.title = "揪團投票";
    if (!localStorage.getItem(TOKEN_KEY)) {
      const ok = await login();
      if (!ok) return renderLogin();
    }
    try {
      if (p.get("e") && p.get("manage")) await pageManage(p.get("e"));
      else if (p.get("e")) await pageEvent(p.get("e"));
      else if (p.get("g")) await pageGroup(p.get("g"));
      else if (p.get("new")) await pageNew();
      else await pageDashboard();
      if (!me) {
        const r = await api("me");
        me = r.user;
      }
      renderWho();
    } catch (err) {
      $app.innerHTML = `<div class="empty">${esc(err.message)}</div><a class="btn ghost" href="./" data-nav="">回我的活動台</a>`;
    }
  }

  async function start() {
    if (window.liff && CFG.LIFF_ID) {
      try {
        await liff.init({ liffId: CFG.LIFF_ID });
      } catch (e) {
        console.error(e);
      }
    }
    restoreRoute();
    route();
  }
  start();
})();
