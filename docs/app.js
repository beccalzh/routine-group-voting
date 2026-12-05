// 揪團投票 — single-page app (no build step). Routes use query params so LIFF links work:
//   ?             我的活動台
//   ?e=<slug>     活動投票頁        ?e=<slug>&manage=1  活動管理   ?e=<slug>&edit=1  編輯活動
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
  // Build stamp (scripts/bump-version.sh). If the server has a newer build than the cached one, reload once.
  const BUILD = "20261205153839";
  fetch(`version.json?t=${Date.now()}`, { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((v) => {
      if (v && v.v && v.v !== BUILD && sessionStorage.getItem("rgv_reloaded") !== v.v) {
        sessionStorage.setItem("rgv_reloaded", v.v);
        location.reload();
      }
    })
    .catch(() => {});

  function toast(msg) {
    const t = document.getElementById("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => (t.hidden = true), 2400);
  }
  // Site-styled dialogs (native confirm/prompt show the site's domain in their title bar).
  function modal(html) {
    const wrap = document.createElement("div");
    wrap.className = "modal-backdrop";
    wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true">${html}</div>`;
    document.body.appendChild(wrap);
    return wrap;
  }
  function askConfirm(message, { ok = "確定", danger = false } = {}) {
    return new Promise((resolve) => {
      const w = modal(`<p class="modal-msg">${esc(message)}</p>
        <div class="modal-actions"><button class="btn ghost" data-a="0">取消</button>
        <button class="btn ${danger ? "danger" : ""}" data-a="1">${esc(ok)}</button></div>`);
      const done = (v) => { w.remove(); resolve(v); };
      w.querySelectorAll("[data-a]").forEach((b) => (b.onclick = () => done(b.dataset.a === "1")));
      w.onclick = (e) => { if (e.target === w) done(false); };
      w.querySelector('[data-a="1"]').focus();
    });
  }
  function showCopy(text, title = "長按下面的文字複製") {
    const w = modal(`<p class="modal-msg">${esc(title)}</p>
      <textarea class="modal-copy" readonly rows="4">${esc(text)}</textarea>
      <div class="modal-actions"><button class="btn" data-a="1">關閉</button></div>`);
    const ta = w.querySelector("textarea");
    ta.focus(); ta.select();
    w.querySelector("[data-a]").onclick = () => w.remove();
    w.onclick = (e) => { if (e.target === w) w.remove(); };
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

  // Google Calendar "add event" link. Events have no end time, so assume 2 hours.
  function gcalUrl(e) {
    const t = (d) => new Date(d).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const start = new Date(e.starts_at), end = new Date(start.getTime() + 2 * 3600e3);
    const q = new URLSearchParams({
      action: "TEMPLATE",
      text: e.title,
      dates: `${t(start)}/${t(end)}`,
      details: `${e.description ? e.description + "\n\n" : ""}活動頁：${shareUrl(`e=${e.slug}`)}`,
    });
    if (e.location) q.set("location", e.location);
    return "https://calendar.google.com/calendar/render?" + q.toString();
  }
  // Opens LINE's own share picker (choose a friend or group), inside or outside LINE.
  function shareLine(text) {
    location.href = "https://line.me/R/share?text=" + encodeURIComponent(text);
  }
  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast("已複製連結");
    } catch {
      showCopy(text);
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
      if (!(await login(true))) renderLogin();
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
  const ROUTE_PARAMS = ["e", "g", "d", "new", "newpoll", "manage", "edit", "group", "from", "poll", "date", "tab"];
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
    const q = routeQuery(location.search) || stateQuery();
    rememberRoute(q);
    // Keep the page in the redirect itself: the login may finish in another browser (e.g. the LINE app),
    // where the saved route in localStorage is not available.
    liff.login({ redirectUri: location.origin + location.pathname + (q ? "?" + q : "") });
  }
  // Instagram / Facebook / Threads in-app browsers cannot hand off to the LINE app for one-tap login.
  const SOCIAL_WEBVIEW = /Instagram|FBAN|FBAV|FB_IAB|Messenger|Barcelona|Threads/i.test(navigator.userAgent);

  // ---------- auth ----------
  async function login(force = false) {
    if (!force && localStorage.getItem(TOKEN_KEY)) return true;
    if (!window.liff || !CFG.LIFF_ID) return false;
    if (!liff.isLoggedIn()) {
      // Inside LINE the login is invisible, so do it right away. Elsewhere show our own login page first
      // instead of jumping straight to LINE's email/password form.
      if (liff.isInClient()) { lineLogin(); return false; }
      return false;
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
      ${routeQuery(location.search) ? `<div class="notice">登入後會直接打開你剛剛點的頁面。</div>` : ""}
      ${SOCIAL_WEBVIEW && CFG.LIFF_ID ? `<div class="notice">你是從 Instagram 或 Facebook 打開的，這裡沒辦法一鍵用 LINE 登入。<br>請點右上角「⋯」，選「在外部瀏覽器開啟」，或複製連結貼到 LINE 打開。</div>
      <div class="stack" style="margin-bottom:10px"><button class="btn line" id="copyHere">複製連結</button></div>` : ""}
      <div class="stack">
        ${CFG.LIFF_ID ? `<button class="btn ${SOCIAL_WEBVIEW ? "ghost" : "line"}" id="loginBtn">${SOCIAL_WEBVIEW ? "還是在這裡登入（要輸入 LINE 帳號密碼）" : "用 LINE 登入"}</button>` :
          `<div class="notice">網站還沒設定 LINE 登入（config.js 的 LIFF_ID）。</div>`}
        ${oa ? `<a class="btn ghost" href="${oa}">加官方帳號好友，接收截止提醒</a>` : ""}
      </div>`;
    const b = document.getElementById("loginBtn");
    if (b) b.onclick = () => lineLogin();
    const ch = document.getElementById("copyHere");
    if (ch) ch.onclick = () => { const q = routeQuery(location.search); copy(q ? shareUrl(q) : shareUrl("").replace(/\?$/, "")); };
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
          <span class="muted">${e.capacity ? `${e.yes_count + e.plus_total} / ${e.capacity} 人${e.yes_count + e.plus_total >= e.capacity ? "・已額滿" : ""}` : `${e.yes_count + e.plus_total} 人參加`}</span>
        </div></a>`;
    };
    $app.innerHTML = `
      <div class="row"><h1>我的活動台</h1><button class="btn small" id="createBtn">＋ 建立</button></div>
      ${me.line_friend ? "" : CFG.LINE_OA_ID ? `<div class="notice">加 <a href="https://line.me/R/ti/p/${encodeURIComponent(CFG.LINE_OA_ID)}">官方帳號</a> 好友，截止前才收得到提醒。</div>` : ""}
      <div class="tabs">
        ${[["open", "進行中"], ["closed", "已截止"], ["mine", "我主揪的"]]
          .map(([k, v]) => `<button class="tab ${k === tab ? "on" : ""}" data-tab="${k}">${v}（${lists[k].length}）</button>`)
          .join("")}
      </div>
      ${list.length ? list.map(card).join("") : `<div class="empty">目前沒有活動</div>`}
      ${(data.polls || []).length ? `<h2>日期投票</h2>${data.polls.map(pollCard).join("")}` : ""}
      <h2>我的群組</h2>
      ${data.groups.length
        ? data.groups.map((g) => `<a class="card" href="?g=${esc(g.invite_code)}" data-nav="g=${esc(g.invite_code)}">
            <div class="row"><span class="title">${esc(g.name)}</span><span class="muted small">${g.member_count} 人</span></div></a>`).join("")
        : `<div class="empty">還沒有群組，按右上角「＋ 建立」就能建一個。</div>`}
      ${(data.archivedGroups || []).length ? `<h2>已刪除的群組（30 天內可復原）</h2>
        ${data.archivedGroups.map((g) => `<a class="card" href="?g=${esc(g.invite_code)}" data-nav="g=${esc(g.invite_code)}">
          <div class="row"><span class="title muted">${esc(g.name)}</span><span class="pill closed">${fmt(g.purge_at)} 前可復原</span></div></a>`).join("")}` : ""}`;
    $app.querySelectorAll("[data-tab]").forEach((b) => (b.onclick = () => go(`tab=${b.dataset.tab}`)));
    document.getElementById("createBtn").onclick = openCreateMenu;
  }

  function openCreateMenu() {
    const w = modal(`<p class="modal-msg"><b>要建立什麼？</b></p>
      <div class="stack">
        <button class="btn create-opt" data-c="event"><b>建立活動</b><span class="muted small">設定時間地點，大家回覆參加或不參加</span></button>
        <button class="btn create-opt" data-c="poll"><b>選日期</b><span class="muted small">列出幾個候選日子，看哪天最多人可以</span></button>
        <button class="btn create-opt" data-c="group"><b>建立群組</b><span class="muted small">先建好群組，再把邀請連結貼到 LINE / IG 群</span></button>
        <button class="btn ghost" data-c="close">取消</button>
      </div>`);
    w.onclick = (e) => { if (e.target === w) w.remove(); };
    w.querySelectorAll("[data-c]").forEach((b) => (b.onclick = () => {
      w.remove();
      if (b.dataset.c === "event") go("new=1");
      else if (b.dataset.c === "poll") go("newpoll=1");
      else if (b.dataset.c === "group") openCreateGroup();
    }));
  }

  function openCreateGroup() {
    const w = modal(`<p class="modal-msg"><b>建立群組</b></p>
      <label for="ng_name">群組名稱</label>
      <input id="ng_name" maxlength="60" placeholder="例如：週三羽球團" style="margin-bottom:14px">
      <div class="modal-actions"><button class="btn ghost" data-a="0">取消</button><button class="btn" data-a="1">建立</button></div>`);
    const input = w.querySelector("#ng_name"), ok = w.querySelector('[data-a="1"]');
    input.focus();
    w.querySelector('[data-a="0"]').onclick = () => w.remove();
    w.onclick = (e) => { if (e.target === w) w.remove(); };
    const submit = async () => {
      const name = input.value.trim();
      if (!name) return toast("請輸入群組名稱");
      ok.disabled = true;
      try { const r = await api("createGroup", { name }); w.remove(); toast("群組已建立，把邀請連結貼到群組吧"); go(`g=${r.group.invite_code}`); }
      catch (err) { toast(err.message); ok.disabled = false; }
    };
    ok.onclick = submit;
    input.onkeydown = (e) => { if (e.key === "Enter") submit(); };
  }

  async function pageEvent(slug) {
    const d = await api("event", { slug });
    const e = d.event;
    document.title = `${e.title}｜揪團投票`;
    const l = left(e.vote_deadline);
    const mine = d.mine?.choice;
    const full = e.is_full && mine !== "yes";
    const cover = (d.files || []).find((f) => f.kind === "cover");
    const atts = (d.files || []).filter((f) => f.kind === "attachment");
    const opts = ["yes", "no"].concat(e.allow_maybe ? ["maybe"] : []);
    const yesList = d.votes.filter((v) => v.choice === "yes");
    const others = d.votes.filter((v) => v.choice !== "yes");
    const person = (v) => `<li>${v.avatar_url ? `<img src="${esc(v.avatar_url)}" alt="">` : `<span class="avatar"></span>`}
      <div><div>${esc(v.display_name)}${v.is_me ? "（我）" : ""}${v.plus_count ? ` +${v.plus_count}` : ""}</div>
      ${v.note ? `<div class="note">${esc(v.note)}</div>` : ""}</div>
      ${v.choice !== "yes" ? `<span class="pill ${v.choice}" style="margin-left:auto">${choiceLabel[v.choice]}</span>` : ""}</li>`;
    $app.innerHTML = `
      <div class="card">
        ${cover?.url ? `<img class="cover" src="${esc(cover.url)}" alt="活動主視覺">` : ""}
        <div class="row"><span class="muted small">${esc(e.group_name)} · 主揪 ${esc(e.creator_name)}</span>${d.canManage ? `<a class="icon-btn" href="?e=${esc(e.slug)}&edit=1" data-nav="e=${esc(e.slug)}&edit=1" aria-label="編輯活動" title="編輯活動">${PENCIL}</a>` : ""}</div>
        <h1>${esc(e.title)}</h1>
        ${e.cancelled ? `<div class="notice">這個活動已取消</div>` : ""}
        ${e.starts_at ? `<div>🗓 ${fmt(e.starts_at)}</div>` : ""}
        ${e.starts_at && !e.cancelled ? `<a class="btn small ghost" style="margin:8px 0 4px" href="${esc(gcalUrl(e))}" target="_blank" rel="noopener">＋ 加到 Google 日曆</a>` : ""}
        ${e.location ? `<div>📍 ${esc(e.location)}</div>` : ""}
        ${e.fee_amount ? `<div>💰 每人 ${Number(e.fee_amount).toLocaleString()} 元</div>` : ""}
        ${e.capacity ? `<div>👥 名額 ${e.seats_taken} / ${e.capacity}${e.is_full ? ` <span class="pill closed">已額滿</span>` : ""}</div>` : ""}
        ${e.description ? `<p style="white-space:pre-wrap">${esc(e.description)}</p>` : ""}
        ${atts.length ? `<div class="filelist">${atts.map((f) => `<a href="${esc(f.url || "#")}" target="_blank" rel="noopener">${CLIP}<span>${esc(f.name)}</span><span class="muted small">${fileSize(f.size)}</span></a>`).join("")}</div>` : ""}
        <div class="countdown ${e.is_open && l.soon ? "soon" : ""}">${e.is_open ? `${l.text}（${fmt(e.vote_deadline)}）` : `投票已於 ${fmt(e.vote_deadline)} 截止`}</div>
      </div>
      <div class="card">
        <div class="title">${e.is_open ? (mine ? "你的選擇（截止前都能改）" : "你會參加嗎？") : "你的選擇"}</div>
        <div class="vote-buttons ${opts.length === 3 ? "three" : ""}">
          ${opts.map((c) => `<button class="vote-btn ${c} ${mine === c ? "on" : ""}" data-choice="${c}" ${e.is_open && !(c === "yes" && full) ? "" : "disabled"}>${c === "yes" && full ? "已額滿" : choiceLabel[c]}</button>`).join("")}
        </div>
        ${full && e.is_open ? `<div class="muted small" style="margin-top:6px">名額已滿，有人改成不參加就會空出位子。</div>` : ""}
        ${e.is_open ? `<input id="note" maxlength="100" placeholder="留言（選填），例如：會晚 30 分到" value="${esc(d.mine?.note || "")}">
        <button class="btn line" id="submitBtn" style="margin-top:10px" ${mine ? "" : "disabled"}>${mine ? "更新回覆" : "送出"}</button>` : (d.mine?.note ? `<div class="muted small">留言：${esc(d.mine.note)}</div>` : "")}
      </div>
      ${mine && CFG.LINE_OA_ID ? `<div class="notice">之後想再看這個活動，打開 LINE 官方帳號，點下方選單的「我的活動台」就能看到你所有的活動。還沒加好友？<a href="https://line.me/R/ti/p/${encodeURIComponent(CFG.LINE_OA_ID)}">點這裡加入</a></div>` : ""}
      ${transferCard(e, d.mine)}
      <div class="card">
        <div class="stats">
          <div class="stat"><b>${d.counts.yes + d.counts.plus}${e.capacity ? `<span class="muted small"> / ${e.capacity}</span>` : ""}</b><span class="muted small">參加</span></div>
          <div class="stat"><b>${d.counts.no}</b><span class="muted small">不參加</span></div>
          ${e.allow_maybe ? `<div class="stat"><b>${d.counts.maybe}</b><span class="muted small">可能</span></div>` : ""}
        </div>
        ${d.isMember
          ? `${yesList.length ? `<ul class="people">${yesList.map(person).join("")}</ul>` : `<div class="muted small">還沒有人報名</div>`}
             ${others.length ? `<h2>其他回覆</h2><ul class="people">${others.map(person).join("")}</ul>` : ""}`
          : `<div class="muted small">投票後就會加入「${esc(e.group_name)}」，可以看到完整名單。</div>`}
      </div>
      <div class="stack">
        <button class="btn line" id="lineShareBtn">傳到 LINE</button>
        <button class="btn ghost" id="shareBtn">複製這個活動的投票連結</button>
        ${e.group_code ? `<button class="btn ghost" id="shareGroupBtn">複製群組連結</button>` : ""}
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
    bindTransfer(slug, () => pageEvent(slug));
    const evText = `【${e.title}】${e.starts_at ? fmt(e.starts_at) + " " : ""}\n${fmt(e.vote_deadline)} 前請投票：\n${shareUrl(`e=${e.slug}`)}`;
    document.getElementById("shareBtn").onclick = () => copy(evText);
    document.getElementById("lineShareBtn").onclick = () => shareLine(evText);
    const sgb = document.getElementById("shareGroupBtn");
    if (sgb) sgb.onclick = () => copy(`【${e.group_name}】群組活動都在這裡：\n${shareUrl(`g=${e.group_code}`)}`);
  }

  function transferCard(e, mine) {
    if (!e.has_bank) return "";
    if (mine?.choice !== "yes" || !e.bank_account) {
      return `<div class="card"><div class="title">轉帳</div><div class="muted small" style="margin-top:6px">回覆「參加」後會顯示主揪的轉帳帳號。</div></div>`;
    }
    const status = mine.pay_confirmed
      ? `<span class="pill yes">主揪已確認收款</span>`
      : mine.pay_last5
      ? `<span class="pill todo">已回報，等主揪確認</span>`
      : `<span class="pill">還沒回報</span>`;
    return `<div class="card stack" id="transfer">
      <div class="row"><span class="title">轉帳給主揪</span>${status}</div>
      ${e.fee_amount ? `<div class="row"><span>金額</span><b>${Number(e.fee_amount).toLocaleString()} 元</b><button class="btn small ghost" data-copy="${esc(e.fee_amount)}">複製</button></div>` : ""}
      <div class="row"><span>銀行</span><b>${esc(e.bank_code)}${e.bank_label ? ` ${esc(e.bank_label)}` : ""}</b><button class="btn small ghost" data-copy="${esc(e.bank_code)}">複製代碼</button></div>
      <div class="row"><span>帳號</span><b style="word-break:break-all">${esc(e.bank_account)}</b><button class="btn small ghost" data-copy="${esc(e.bank_account.replace(/-/g, ""))}">複製帳號</button></div>
      <label for="last5">轉帳完成後，填你的帳號末五碼</label>
      <div class="sharebox"><input id="last5" inputmode="numeric" maxlength="5" pattern="[0-9]{5}" placeholder="例如 12345" value="${esc(mine.pay_last5 || "")}">
      <button class="btn small line" id="last5Btn">${mine.pay_last5 ? "更新" : "回報"}</button></div>
    </div>`;
  }
  function bindTransfer(slug, rerender) {
    $app.querySelectorAll("[data-copy]").forEach((b) => (b.onclick = async () => {
      try { await navigator.clipboard.writeText(b.dataset.copy); toast("已複製"); } catch { showCopy(b.dataset.copy); }
    }));
    const btn = document.getElementById("last5Btn");
    if (btn) btn.onclick = async () => {
      const v = document.getElementById("last5").value.trim();
      if (!/^[0-9]{5}$/.test(v)) return toast("請輸入 5 位數字");
      btn.disabled = true;
      try { await api("reportPayment", { slug, last5: v }); toast("已回報，等主揪確認"); await rerender(); }
      catch (err) { toast(err.message); btn.disabled = false; }
    };
  }

  // ---- Cover image and attachments ----
  const MAX_ATTACHMENTS = 5;
  const MAX_FILE = 10 * 1024 * 1024;
  const CLIP = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.4 11.1-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5"/></svg>';
  const fileSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  let formFiles = null;

  // Call right after the form is on the page.
  function bindFileInputs(files = []) {
    formFiles = {
      cover: files.find((f) => f.kind === "cover") || null,
      coverNew: null, coverRemoved: false,
      atts: files.filter((f) => f.kind === "attachment"),
      attsRemoved: new Set(), attsNew: [],
    };
    const render = () => {
      const F = formFiles;
      const coverSrc = F.coverNew ? URL.createObjectURL(F.coverNew) : !F.coverRemoved && F.cover ? F.cover.url : null;
      document.getElementById("f_cover_box").innerHTML = coverSrc
        ? `<img class="cover" src="${esc(coverSrc)}" alt="主視覺預覽">
           <div class="row" style="gap:8px;justify-content:flex-start;margin-top:10px">
             <label class="btn small ghost filepick">更換<input type="file" accept="image/*" id="f_cover_input" hidden></label>
             <button class="btn small ghost" type="button" id="f_cover_rm">移除</button></div>`
        : `<label class="btn small ghost filepick">＋ 上傳主視覺<input type="file" accept="image/*" id="f_cover_input" hidden></label>`;
      const rows = [
        ...F.atts.filter((a) => !F.attsRemoved.has(a.id)).map((a) => ({ key: `o:${a.id}`, name: a.name, size: a.size })),
        ...F.attsNew.map((f, i) => ({ key: `n:${i}`, name: f.name, size: f.size })),
      ];
      document.getElementById("f_att_list").innerHTML = rows.map((r) => `
        <div class="sharebox"><span class="fname">${CLIP} ${esc(r.name)} <span class="muted small">${fileSize(r.size)}</span></span>
        <button class="btn small ghost" type="button" data-rm="${esc(r.key)}">刪除</button></div>`).join("");
      document.getElementById("f_cover_input").onchange = (ev) => {
        const f = ev.target.files[0];
        if (!f) return;
        if (!f.type.startsWith("image/")) return toast("主視覺要是圖片");
        F.coverNew = f; F.coverRemoved = false; render();
      };
      const rm = document.getElementById("f_cover_rm");
      if (rm) rm.onclick = () => { F.coverNew = null; F.coverRemoved = true; render(); };
      document.querySelectorAll("#f_att_list [data-rm]").forEach((b) => (b.onclick = () => {
        const [t, id] = b.dataset.rm.split(":");
        if (t === "o") F.attsRemoved.add(id); else F.attsNew.splice(Number(id), 1);
        render();
      }));
    };
    document.getElementById("f_att_input").onchange = (ev) => {
      const F = formFiles;
      for (const f of ev.target.files) {
        const count = F.atts.length - F.attsRemoved.size + F.attsNew.length;
        if (count >= MAX_ATTACHMENTS) { toast(`附件最多 ${MAX_ATTACHMENTS} 個`); break; }
        if (f.size > MAX_FILE) { toast(`${f.name} 超過 10MB`); continue; }
        F.attsNew.push(f);
      }
      ev.target.value = "";
      render();
    };
    render();
  }

  // Shrink big photos before upload (max 1600px, JPEG) to keep storage small.
  async function shrinkImage(file) {
    if (!file.type.startsWith("image/") || file.type === "image/gif") return file;
    const img = await createImageBitmap(file).catch(() => null);
    if (!img) return file;
    const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
    if (scale === 1 && file.size < 800 * 1024) return file;
    const c = document.createElement("canvas");
    c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.85));
    return blob ? new File([blob], file.name.replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg" }) : file;
  }

  async function uploadFile(slug, kind, file) {
    const mime = file.type || "application/octet-stream";
    const r = await api("fileUploadUrl", { slug, kind, name: file.name, size: file.size, mime });
    const res = await fetch(r.uploadUrl, { method: "PUT", headers: { "Content-Type": mime }, body: file });
    if (!res.ok) throw new Error(`${file.name} 上傳失敗`);
    await api("fileAttach", { slug, kind, path: r.path, name: file.name, mime });
  }

  // Apply the form's file changes to a saved event.
  async function syncFiles(slug, status) {
    const F = formFiles;
    if (!F) return;
    for (const id of F.attsRemoved) await api("fileDelete", { slug, id });
    if (F.coverRemoved && F.cover && !F.coverNew) await api("fileDelete", { slug, id: F.cover.id });
    if (F.coverNew) { status?.("上傳主視覺…"); await uploadFile(slug, "cover", await shrinkImage(F.coverNew)); }
    for (let i = 0; i < F.attsNew.length; i++) {
      status?.(`上傳附件 ${i + 1}/${F.attsNew.length}…`);
      await uploadFile(slug, "attachment", F.attsNew[i]);
    }
    formFiles = null;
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
      <label class="check"><input type="checkbox" id="f_maybe" ${e.allow_maybe ? "checked" : ""}> 開放「可能」選項</label>
      <label>人數上限（選填）</label>
      <input id="f_capacity" type="number" inputmode="numeric" min="1" step="1" value="${esc(e.capacity ?? "")}" placeholder="不填就不限人數">
      <div class="muted small">報名參加的人數（含攜伴）到上限後，其他人就不能再選「參加」。</div>
      <h2>主視覺與附件（選填）</h2>
      <label>主視覺圖片</label>
      <div id="f_cover_box"></div>
      <label>附件（最多 ${MAX_ATTACHMENTS} 個，每個 10MB 內）</label>
      <div id="f_att_list" class="stack"></div>
      <label class="btn small ghost filepick">＋ 加附件<input type="file" id="f_att_input" multiple hidden></label>
      <h2>收款（選填）</h2>
      <div class="muted small">填了帳號，回覆參加的人會看到轉帳資訊，轉完填末五碼給你對帳。</div>
      <label>每人費用（元）</label>
      <input id="f_fee" type="number" inputmode="numeric" min="0" step="1" value="${esc(e.fee_amount ?? "")}" placeholder="例如 250">
      <label>銀行代碼</label>
      <input id="f_bankcode" inputmode="numeric" maxlength="3" value="${esc(e.bank_code || "")}" placeholder="例如 812">
      <label>銀行名稱 / 戶名</label>
      <input id="f_banklabel" maxlength="40" value="${esc(e.bank_label || "")}" placeholder="例如 台新銀行 王小明">
      <label>帳號</label>
      <input id="f_bankaccount" inputmode="numeric" maxlength="24" value="${esc(e.bank_account || "")}" placeholder="只填數字">`;
  }
  const readForm = () => ({
    title: document.getElementById("f_title").value,
    startsAt: fromLocalInput(document.getElementById("f_starts").value),
    location: document.getElementById("f_location").value,
    description: document.getElementById("f_desc").value,
    voteDeadline: fromLocalInput(document.getElementById("f_deadline").value),
    allowMaybe: document.getElementById("f_maybe").checked,
    capacity: document.getElementById("f_capacity").value === "" ? null : Number(document.getElementById("f_capacity").value),
    feeAmount: document.getElementById("f_fee").value === "" ? null : Number(document.getElementById("f_fee").value),
    bankCode: document.getElementById("f_bankcode").value.trim(),
    bankLabel: document.getElementById("f_banklabel").value.trim(),
    bankAccount: document.getElementById("f_bankaccount").value.trim(),
  });

  async function pageNew() {
    const p = params();
    const data = await api("me");
    me = data.user;
    renderWho();
    let base = data.lastBank ? { ...data.lastBank } : {};
    let groupId = p.get("group") || data.groups.find((g) => g.can_create !== false)?.id || "";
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
    if (p.get("poll")) {
      const src = await api("poll", { slug: p.get("poll") });
      const start = p.get("date");
      const dl = start ? new Date(new Date(start).getTime() - 864e5) : null;
      base = { ...base, title: src.poll.title, location: src.poll.location, description: src.poll.description,
        starts_at: start, vote_deadline: dl && dl > new Date() ? dl.toISOString() : undefined };
      groupId = src.poll.group_id;
    }
    const groups = data.groups.filter((g) => g.can_create !== false);
    $app.innerHTML = `
      <h1>${p.get("poll") ? "用選定的日期開活動" : p.get("from") ? "複製活動" : "開新活動"}</h1>
      <div class="card">
        ${groups.length ? "" : `<label>群組名稱 *</label><input id="f_newgroup" placeholder="例如：週三羽球團" maxlength="60">`}
        ${eventForm(base, groups, groupId)}
      </div>
      <button class="btn line" id="saveBtn">建立並取得分享連結</button>`;
    bindFileInputs([]);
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
        const r = await api("createEvent", { groupId: gid, templateOf: base.id || null, fromPoll: p.get("poll") || null, ...f });
        try { await syncFiles(r.slug, (t) => (ev.target.textContent = t)); }
        catch (err) { toast(`活動已建立，但${err.message}，可以到編輯頁再上傳`); return go(`e=${r.slug}`); }
        toast("活動已建立");
        go(`e=${r.slug}`);
      } catch (err) {
        toast(err.message);
        ev.target.disabled = false;
      }
    };
  }

  const PENCIL = '<svg class="ico" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';

  async function pageEdit(slug) {
    const d = await api("event", { slug });
    const e = d.event;
    if (!d.canManage) return go(`e=${slug}`);
    $app.innerHTML = `
      <h1>編輯活動</h1>
      <div class="card">${eventForm(e)}</div>
      <div class="stack">
        <button class="btn" id="saveBtn">儲存修改</button>
        <a class="btn ghost" href="?e=${esc(e.slug)}" data-nav="e=${esc(e.slug)}">取消</a>
      </div>`;
    bindFileInputs(d.files || []);
    const b = document.getElementById("saveBtn");
    b.onclick = async () => {
      b.disabled = true;
      let saved = false;
      try {
        const f = readForm();
        if (!f.title.trim()) throw new Error("請輸入活動名稱");
        if (!f.voteDeadline) throw new Error("請設定投票截止時間");
        await api("updateEvent", { slug, ...f });
        saved = true;
        await syncFiles(slug, (t) => (b.textContent = t));
        toast("已更新活動資訊"); go(`e=${slug}`);
      }
      catch (err) {
        toast(saved ? `活動資訊已儲存，但${err.message}` : err.message);
        if (saved) return pageEdit(slug);
        b.disabled = false; b.textContent = "儲存修改";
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
        <div class="muted small">活動投票連結（點開直接投這個活動）</div>
        <div class="sharebox"><input readonly value="${esc(shareUrl(`e=${e.slug}`))}"><button class="btn small" id="copyLink">複製</button></div>
        <button class="btn line" id="lineLink">把活動連結傳到 LINE</button>
        ${e.group_code ? `<div class="muted small">群組連結（看得到群組所有活動）</div><div class="sharebox"><input readonly value="${esc(shareUrl(`g=${e.group_code}`))}"><button class="btn small" id="copyGroup">複製</button></div>` : ""}
        <button class="btn ghost" id="copyList">複製參加名單文字</button>
      </div>
      ${e.has_bank ? (() => {
        const reported = yes.filter((v) => v.pay_last5).length, confirmed = yes.filter((v) => v.pay_confirmed).length;
        return `<div class="card"><div class="row"><span class="title">收款對帳</span><span class="muted small">已確認 ${confirmed} / 已回報 ${reported} / 參加 ${yes.length}</span></div>
          <ul class="people">${yes.map((v) => `<li>
            <div><div>${esc(v.display_name)}</div><div class="note">${v.pay_last5 ? `末五碼 <b>${esc(v.pay_last5)}</b>` : "還沒回報"}</div></div>
            <button class="btn small ${v.pay_confirmed ? "line" : "ghost"}" style="margin-left:auto" data-confirm="${esc(v.user_id)}" data-on="${v.pay_confirmed ? "1" : ""}">${v.pay_confirmed ? "已確認 ✓" : "確認收款"}</button>
          </li>`).join("") || `<li class="muted small">還沒有人參加</li>`}</ul></div>`;
      })() : ""}
      ${d.notVoted.length ? `<div class="card"><div class="title">群組裡還沒投票（${d.notVoted.length}）</div>
        <div class="muted small" style="margin-top:6px">${d.notVoted.map((x) => esc(x.display_name)).join("、")}</div></div>` : ""}
      <div class="stack">
        <a class="btn" href="?e=${esc(e.slug)}&edit=1" data-nav="e=${esc(e.slug)}&edit=1">${PENCIL} 編輯活動資訊</a>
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
    document.getElementById("lineLink").onclick = () => shareLine(`【${e.title}】${fmt(e.vote_deadline)} 前請投票：\n${shareUrl(`e=${e.slug}`)}`);
    const cg = document.getElementById("copyGroup");
    if (cg) cg.onclick = () => copy(shareUrl(`g=${e.group_code}`));
    document.getElementById("copyList").onclick = () => copy(listText);
    $app.querySelectorAll("[data-confirm]").forEach((b) => (b.onclick = async () => {
      const on = !!b.dataset.on;
      if (on && !(await askConfirm("取消這筆的收款確認？"))) return;
      b.disabled = true;
      try { await api("confirmPayment", { slug, userId: b.dataset.confirm, confirmed: !on }); await pageManage(slug); }
      catch (err) { toast(err.message); b.disabled = false; }
    }));
    run("dupBtn", async () => go(`new=1&from=${slug}`));
    run("closeBtn", async () => { if (await askConfirm("確定現在就截止投票？", { ok: "立即截止" })) { await api("closeNow", { slug }); toast("已截止"); await pageManage(slug); } });
    run("cancelBtn", async () => { await api("setCancelled", { slug, cancelled: !e.cancelled }); await pageManage(slug); });
    run("delBtn", async () => { if (await askConfirm("刪除後無法復原，確定刪除這個活動？", { ok: "刪除", danger: true })) { await api("deleteEvent", { slug }); toast("已刪除"); go(""); } });
  }

  async function pageGroup(code) {
    let d = await api("group", { code });
    if (d.archived) {
      const until = new Date(new Date(d.archived_at).getTime() + 30 * 864e5);
      $app.innerHTML = `<div class="hero"><h1>${esc(d.group.name)}</h1>
        <p class="muted">這個群組已刪除（封存中），${fmt(until.toISOString())} 前都可以復原。</p></div>
        <div class="stack"><button class="btn line" id="restoreBtn">復原群組</button>
        <a class="btn ghost" href="./" data-nav="">回我的活動台</a></div>`;
      document.getElementById("restoreBtn").onclick = async () => {
        try { await api("restoreGroup", { code }); toast("已復原"); pageGroup(code); } catch (err) { toast(err.message); }
      };
      return;
    }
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
      <div class="row"><h1 id="gName">${esc(d.group.name)}</h1>${d.isOwner ? `<button class="icon-btn" id="renameBtn" aria-label="編輯群組名稱" title="編輯群組名稱">${PENCIL}</button>` : ""}</div>
      <div id="renameBox" class="card stack" hidden>
        <label for="renameInput">群組名稱</label>
        <input id="renameInput" maxlength="60" value="${esc(d.group.name)}">
        <div class="modal-actions"><button class="btn ghost" id="renameCancel">取消</button><button class="btn" id="renameSave">儲存</button></div>
      </div>
      <div class="card stack">
        <div class="muted small">邀請連結（貼到 LINE / IG 群組）</div>
        <div class="sharebox"><input readonly value="${esc(shareUrl(`g=${d.group.invite_code}`))}"><button class="btn small" id="copyG">複製</button></div>
        <button class="btn ghost" id="lineG">把邀請連結傳到 LINE</button>
        ${d.canCreate ? `<a class="btn line" href="?new=1&group=${esc(d.group.id)}" data-nav="new=1&group=${esc(d.group.id)}">在這個群組開活動</a>
        <a class="btn ghost" href="?newpoll=1&group=${esc(d.group.id)}" data-nav="newpoll=1&group=${esc(d.group.id)}">在這個群組開日期投票</a>`
        : `<div class="muted small">這個群組只有主揪和共同主揪可以開活動。</div>`}
      </div>
      ${(d.polls || []).length ? `<h2>日期投票</h2>${d.polls.map(pollCard).join("")}` : ""}
      <h2>活動</h2>
      ${d.events.length ? d.events.map((e) => `<a class="card" href="?e=${esc(e.slug)}" data-nav="e=${esc(e.slug)}">
        <div class="row"><span class="title">${esc(e.title)}</span>${e.is_open ? `<span class="pill yes">進行中</span>` : `<span class="pill closed">已截止</span>`}</div>
        ${e.starts_at ? `<div class="muted small">${fmt(e.starts_at)}</div>` : ""}
        <div class="muted small">投票 ${fmt(e.vote_deadline)} 截止</div></a>`).join("") : `<div class="empty">還沒有活動</div>`}
      <div class="row"><h2>成員（${d.memberCount ?? d.members.length}）</h2>${d.managesMembers ? `<button class="btn small ghost" id="addMemberBtn">＋ 加成員</button>` : ""}</div>
      ${!d.managesMembers ? `<div class="card muted small">成員名單只有主揪和共同主揪看得到。</div>` : `<div class="card"><ul class="people">${d.members.map((m) => `<li>${m.avatar_url ? `<img src="${esc(m.avatar_url)}" alt="">` : `<span class="avatar"></span>`}
        <span class="mname">${esc(m.display_name)}</span>
        <span class="macts">
          ${m.role !== "member" ? `<span class="pill">${m.role === "owner" ? "主揪" : "共同主揪"}</span>` : ""}
          ${(() => {
            const canRole = d.isOwner && m.user_id && m.role !== "owner";
            const canRemove = m.user_id && m.role !== "owner" && (d.isOwner || m.role === "member") && d.managesMembers;
            if (!canRole && !canRemove) return "";
            return `<button class="btn small ghost" data-manage="${esc(m.user_id)}" data-name="${esc(m.display_name)}" data-cur="${m.role}" data-canrole="${canRole ? 1 : ""}" data-canremove="${canRemove ? 1 : ""}">管理</button>`;
          })()}
        </span></li>`).join("")}</ul></div>`}
      <h2>群組設定</h2>
      <div class="card stack">
        ${d.isOwner ? `
          <label for="createPolicy" style="margin-top:0">誰可以在這個群組開活動和選日期</label>
          <select id="createPolicy">
            <option value="all" ${d.group.create_policy !== "admins" ? "selected" : ""}>所有成員</option>
            <option value="admins" ${d.group.create_policy === "admins" ? "selected" : ""}>只有主揪和共同主揪</option>
          </select>
          <div class="muted small">共同主揪可以開活動、管理群組裡所有活動，也可以加入或移除一般成員。改名稱、刪群組、指派共同主揪只有你能做。</div>`: ""}
        ${d.isOwner ? `
          <button class="btn danger" id="delGroupBtn">刪除群組</button>
          <div id="delGroupBox" class="stack" hidden>
            <div class="notice">刪除後，群組和裡面的活動、日期投票會從所有人的活動台消失。30 天內你可以在活動台的「已刪除的群組」復原，之後就會永久刪除。</div>
            <label for="delGroupName">請輸入群組名稱「${esc(d.group.name)}」確認</label>
            <input id="delGroupName" autocomplete="off">
            <button class="btn danger" id="delGroupConfirm" disabled>確認刪除</button>
          </div>` : `<button class="btn ghost" id="leaveGroupBtn">退出群組</button>`}
      </div>`;
    document.getElementById("copyG").onclick = () => copy(shareUrl(`g=${d.group.invite_code}`));
    document.getElementById("lineG").onclick = () => shareLine(`邀請你加入「${d.group.name}」，活動都在這裡：\n${shareUrl(`g=${d.group.invite_code}`)}`);
    const cp = document.getElementById("createPolicy");
    if (cp) cp.onchange = async () => {
      cp.disabled = true;
      try { await api("setGroupSettings", { code, createPolicy: cp.value }); toast("已更新權限"); }
      catch (err) { toast(err.message); }
      cp.disabled = false;
    };
    const roleAction = async (b) => {
      const toAdmin = b.dataset.to === "admin";
      if (!(await askConfirm(toAdmin ? `把「${b.dataset.name}」設為共同主揪？對方可以開活動、管理所有活動和一般成員。` : `取消「${b.dataset.name}」的共同主揪？`, { ok: toAdmin ? "設為共同主揪" : "取消共同主揪" }))) return;
      b.disabled = true;
      try { await api("setMemberRole", { code, userId: b.dataset.role, role: b.dataset.to }); toast("已更新"); pageGroup(code); }
      catch (err) { toast(err.message); b.disabled = false; }
    };
    if (d.isOwner) {
      const box = document.getElementById("renameBox"), input = document.getElementById("renameInput");
      document.getElementById("renameBtn").onclick = () => { box.hidden = !box.hidden; input.value = d.group.name; if (!box.hidden) input.focus(); };
      document.getElementById("renameCancel").onclick = () => (box.hidden = true);
      document.getElementById("renameSave").onclick = async (ev) => {
        const name = input.value.trim();
        if (!name) return toast("請輸入群組名稱");
        ev.target.disabled = true;
        try { await api("renameGroup", { code, name }); toast("已更新群組名稱"); pageGroup(code); }
        catch (err) { toast(err.message); ev.target.disabled = false; }
      };
    }
    if (d.managesMembers) {
      const removeAction = async (b) => {
        if (!(await askConfirm(`把「${b.dataset.name}」移出群組？對方之後還是可以用邀請連結重新加入。`, { ok: "移除", danger: true }))) return;
        b.disabled = true;
        try { await api("removeMember", { code, userId: b.dataset.remove }); toast("已移除"); pageGroup(code); }
        catch (err) { toast(err.message); b.disabled = false; }
      };
      $app.querySelectorAll("[data-manage]").forEach((b) => (b.onclick = () => {
        const id = b.dataset.manage, name = b.dataset.name, admin = b.dataset.cur === "admin";
        const w = modal(`<p class="modal-msg"><b>${esc(name)}</b></p>
          <div class="stack">
            ${b.dataset.canrole ? `<button class="btn ghost" data-role="${esc(id)}" data-to="${admin ? "member" : "admin"}" data-name="${esc(name)}">${admin ? "取消共同主揪" : "設為共同主揪"}</button>` : ""}
            ${b.dataset.canremove ? `<button class="btn danger" data-remove="${esc(id)}" data-name="${esc(name)}">移出群組</button>` : ""}
            <button class="btn ghost" data-a="0">取消</button>
          </div>`);
        w.onclick = (e) => { if (e.target === w) w.remove(); };
        w.querySelector("[data-a]").onclick = () => w.remove();
        const r = w.querySelector("[data-role]"), x = w.querySelector("[data-remove]");
        if (r) r.onclick = () => { w.remove(); roleAction(r); };
        if (x) x.onclick = () => { w.remove(); removeAction(x); };
      }));
      document.getElementById("addMemberBtn").onclick = () => {
        const c = d.candidates || [];
        const w = modal(`<p class="modal-msg"><b>加成員到「${esc(d.group.name)}」</b></p>
          ${c.length ? `<div class="muted small" style="margin-bottom:6px">你其他群組裡的人：</div>
            <ul class="people pick-list">${c.map((u) => `<li><label class="check" style="margin:0;width:100%">
              <input type="checkbox" value="${esc(u.user_id)}">
              ${u.avatar_url ? `<img src="${esc(u.avatar_url)}" alt="">` : `<span class="avatar"></span>`}<span>${esc(u.display_name)}</span></label></li>`).join("")}</ul>`
            : `<div class="muted small">你其他群組裡沒有可以直接加的人。</div>`}
          <div class="muted small" style="margin:12px 0 6px">其他人請傳邀請連結給他，點開就會加入：</div>
          <button class="btn ghost" data-act="copy" style="margin-bottom:12px">複製邀請連結</button>
          <div class="modal-actions"><button class="btn ghost" data-act="close">取消</button>${c.length ? `<button class="btn" data-act="add" disabled>加入</button>` : ""}</div>`);
        const addBtn = w.querySelector('[data-act="add"]');
        const picked = () => [...w.querySelectorAll("input[type=checkbox]:checked")].map((x) => x.value);
        w.querySelectorAll("input[type=checkbox]").forEach((x) => (x.onchange = () => {
          const n = picked().length;
          addBtn.disabled = !n; addBtn.textContent = n ? `加入 ${n} 人` : "加入";
        }));
        w.querySelector('[data-act="copy"]').onclick = () => copy(shareUrl(`g=${d.group.invite_code}`));
        w.querySelector('[data-act="close"]').onclick = () => w.remove();
        w.onclick = (e) => { if (e.target === w) w.remove(); };
        if (addBtn) addBtn.onclick = async () => {
          addBtn.disabled = true;
          try { const r = await api("addMembers", { code, userIds: picked() }); w.remove(); toast(`已加入 ${r.added} 人`); pageGroup(code); }
          catch (err) { toast(err.message); addBtn.disabled = false; }
        };
      };
    }
    const dgb = document.getElementById("delGroupBtn");
    if (dgb) {
      const box = document.getElementById("delGroupBox"), input = document.getElementById("delGroupName"), ok = document.getElementById("delGroupConfirm");
      dgb.onclick = () => { box.hidden = !box.hidden; input.value = ""; ok.disabled = true; };
      input.oninput = () => (ok.disabled = input.value.trim() !== d.group.name);
      ok.onclick = async () => {
        ok.disabled = true;
        try { await api("archiveGroup", { code, confirmName: input.value.trim() }); toast("群組已刪除，30 天內可復原"); go(""); }
        catch (err) { toast(err.message); ok.disabled = false; }
      };
    }
    const lgb = document.getElementById("leaveGroupBtn");
    if (lgb) lgb.onclick = async () => {
      if (!(await askConfirm(`確定退出「${d.group.name}」？之後要重新點邀請連結才能加入。`, { ok: "退出", danger: true }))) return;
      try { await api("leaveGroup", { code }); toast("已退出群組"); go(""); } catch (err) { toast(err.message); }
    };
  }

  // ---------- date polls ----------
  function pollCard(x) {
    const status = !x.is_open ? `<span class="pill closed">已截止</span>`
      : x.voted === false ? `<span class="pill todo">還沒選</span>`
      : x.voted ? `<span class="pill yes">已選</span>` : `<span class="pill yes">進行中</span>`;
    return `<a class="card" href="?d=${esc(x.slug)}" data-nav="d=${esc(x.slug)}">
      <div class="row"><span class="title">📅 ${esc(x.title)}</span>${status}</div>
      ${x.group_name ? `<div class="muted small">${esc(x.group_name)}</div>` : ""}
      <div class="muted small">${x.deadline ? `投票 ${fmt(x.deadline)} 截止` : "選日期中"}${x.voter_count != null ? ` · ${x.voter_count} 人已選` : ""}</div></a>`;
  }

  async function pageNewPoll() {
    const p = params();
    const data = await api("me");
    me = data.user;
    renderWho();
    const groups = data.groups.filter((g) => g.can_create !== false);
    const groupId = p.get("group") || groups[0]?.id || "";
    const defaultDeadline = new Date(Date.now() + 2 * 864e5);
    defaultDeadline.setHours(22, 0, 0, 0);
    $app.innerHTML = `
      <h1>開日期投票</h1>
      <div class="muted small" style="margin-bottom:12px">列出幾個候選日子讓大家勾「可以」，之後你可以任選一天，一鍵開成活動。</div>
      <div class="card">
        ${groups.length ? `<label>群組</label><select id="f_group">
          ${groups.map((g) => `<option value="${esc(g.id)}" ${g.id === groupId ? "selected" : ""}>${esc(g.name)}</option>`).join("")}
          <option value="__new">＋ 建立新群組…</option></select>
          <input id="f_newgroup" placeholder="新群組名稱" maxlength="60" hidden>` :
          `<label>群組名稱 *</label><input id="f_newgroup" placeholder="例如：週三羽球團" maxlength="60">`}
        <label>名稱 *</label>
        <input id="f_title" maxlength="80" placeholder="例如：12 月聚餐">
        <label>地點</label>
        <input id="f_location" maxlength="120">
        <label>說明</label>
        <textarea id="f_desc" maxlength="1000"></textarea>
        <label>候選日期與時間 *（至少 2 個）</label>
        <div id="optList" class="stack"></div>
        <button class="btn small ghost" id="addOpt" style="margin-top:8px">＋ 再加一個日期</button>
        <label>選日期截止時間</label>
        <input id="f_deadline" type="datetime-local" value="${esc(toLocalInput(defaultDeadline.toISOString()))}">
      </div>
      <button class="btn line" id="savePoll">建立日期投票</button>`;
    const list = document.getElementById("optList");
    const addRow = (iso) => {
      const div = document.createElement("div");
      div.className = "sharebox";
      div.innerHTML = `<input type="datetime-local" class="opt" value="${esc(iso ? toLocalInput(iso) : "")}"><button class="btn small ghost" type="button">刪除</button>`;
      div.querySelector("button").onclick = () => div.remove();
      list.appendChild(div);
    };
    for (let i = 1; i <= 3; i++) {
      const d = new Date(Date.now() + (i + 3) * 864e5);
      d.setHours(19, 0, 0, 0);
      addRow(d.toISOString());
    }
    document.getElementById("addOpt").onclick = () => {
      const vals = [...list.querySelectorAll(".opt")].map((x) => x.value).filter(Boolean).sort();
      const last = vals.length ? new Date(vals[vals.length - 1]) : new Date();
      addRow(new Date(last.getTime() + 864e5).toISOString());
    };
    const sel = document.getElementById("f_group");
    if (sel) sel.onchange = () => (document.getElementById("f_newgroup").hidden = sel.value !== "__new");
    document.getElementById("savePoll").onclick = async (ev) => {
      ev.target.disabled = true;
      try {
        let gid = sel ? sel.value : "__new";
        if (gid === "__new") {
          const name = document.getElementById("f_newgroup").value.trim();
          if (!name) throw new Error("請輸入群組名稱");
          gid = (await api("createGroup", { name })).group.id;
        }
        const title = document.getElementById("f_title").value.trim();
        if (!title) throw new Error("請輸入名稱");
        const options = [...list.querySelectorAll(".opt")].map((x) => x.value).filter(Boolean).map(fromLocalInput);
        if (options.length < 2) throw new Error("至少要 2 個候選日期");
        const r = await api("createPoll", {
          groupId: gid, title, options,
          location: document.getElementById("f_location").value,
          description: document.getElementById("f_desc").value,
          deadline: fromLocalInput(document.getElementById("f_deadline").value),
        });
        toast("日期投票已建立");
        go(`d=${r.slug}`);
      } catch (err) {
        toast(err.message);
        ev.target.disabled = false;
      }
    };
  }

  async function pageEditPoll(slug) {
    const d = await api("poll", { slug });
    const x = d.poll;
    if (!d.canManage) return go(`d=${slug}`);
    $app.innerHTML = `
      <h1>編輯日期投票</h1>
      <div class="card">
        <label>名稱 *</label>
        <input id="f_title" maxlength="80" value="${esc(x.title)}">
        <label>地點</label>
        <input id="f_location" maxlength="120" value="${esc(x.location || "")}">
        <label>說明</label>
        <textarea id="f_desc" maxlength="1000">${esc(x.description || "")}</textarea>
        <label>候選日期與時間 *（至少 2 個）</label>
        <div id="optList" class="stack"></div>
        <button class="btn small ghost" id="addOpt" style="margin-top:8px">＋ 再加一個日期</button>
        <div class="muted small" style="margin-top:6px">刪掉已經有人勾的日期，那些勾選也會一起刪除。</div>
        <label>選日期截止時間</label>
        <input id="f_deadline" type="datetime-local" value="${esc(x.deadline ? toLocalInput(x.deadline) : "")}">
      </div>
      <div class="stack">
        <button class="btn" id="savePoll">儲存修改</button>
        <a class="btn ghost" href="?d=${esc(x.slug)}" data-nav="d=${esc(x.slug)}">取消</a>
      </div>`;
    const list = document.getElementById("optList");
    const counts = new Map(d.options.map((o) => [new Date(o.starts_at).getTime(), o.count]));
    const addRow = (iso, count = 0) => {
      const div = document.createElement("div");
      div.className = "sharebox";
      div.innerHTML = `<input type="datetime-local" class="opt" value="${esc(iso ? toLocalInput(iso) : "")}">${count ? `<span class="muted small" style="white-space:nowrap">${count} 人</span>` : ""}<button class="btn small ghost" type="button">刪除</button>`;
      div.querySelector("button").onclick = () => div.remove();
      list.appendChild(div);
    };
    d.options.forEach((o) => addRow(o.starts_at, o.count));
    document.getElementById("addOpt").onclick = () => {
      const vals = [...list.querySelectorAll(".opt")].map((i) => i.value).filter(Boolean).sort();
      const last = vals.length ? new Date(vals[vals.length - 1]) : new Date();
      addRow(new Date(last.getTime() + 864e5).toISOString());
    };
    document.getElementById("savePoll").onclick = async (ev) => {
      ev.target.disabled = true;
      try {
        const title = document.getElementById("f_title").value.trim();
        if (!title) throw new Error("請輸入名稱");
        const options = [...list.querySelectorAll(".opt")].map((i) => i.value).filter(Boolean).map(fromLocalInput);
        if (options.length < 2) throw new Error("至少要 2 個候選日期");
        const kept = new Set(options.map((o) => new Date(o).getTime()));
        const lost = [...counts].filter(([t, n]) => n > 0 && !kept.has(t)).reduce((a, [, n]) => a + n, 0);
        if (lost && !(await askConfirm(`有 ${lost} 個勾選在被刪掉的日期上，儲存後會一起刪除，確定嗎？`, { ok: "儲存", danger: true }))) { ev.target.disabled = false; return; }
        await api("updatePoll", {
          slug, title, options,
          location: document.getElementById("f_location").value,
          description: document.getElementById("f_desc").value,
          deadline: fromLocalInput(document.getElementById("f_deadline").value),
        });
        toast("已更新日期投票");
        go(`d=${slug}`);
      } catch (err) {
        toast(err.message);
        ev.target.disabled = false;
      }
    };
  }

  async function pagePoll(slug) {
    const d = await api("poll", { slug });
    const x = d.poll;
    document.title = `${x.title}｜選日期`;
    const max = Math.max(1, ...d.options.map((o) => o.count));
    const picked = new Set(d.options.filter((o) => o.mine).map((o) => o.id));
    const optRow = (o) => `
      <li style="display:block">
        <div class="row">
          <button class="vote-btn yes ${o.mine ? "on" : ""}" data-opt="${esc(o.id)}" style="flex:1;text-align:left;padding:12px" ${x.is_open ? "" : "disabled"}>
            ${fmt(o.starts_at)}
          </button>
          <b style="min-width:48px;text-align:right">${o.count} 人</b>
        </div>
        <div style="height:6px;background:var(--bg);border-radius:3px;margin:6px 0"><div style="height:6px;border-radius:3px;background:var(--green);width:${Math.round((o.count / max) * 100)}%"></div></div>
        ${o.voters.length ? `<div class="muted small">${o.voters.map((v) => esc(v.name)).join("、")}</div>` : ""}
        ${d.canManage ? (o.event_slug
          ? `<a class="btn small ghost" style="margin-top:6px" href="?e=${esc(o.event_slug)}" data-nav="e=${esc(o.event_slug)}">已用這天開活動 →</a>`
          : `<a class="btn small line" style="margin-top:6px" href="?new=1&poll=${esc(x.slug)}&date=${encodeURIComponent(o.starts_at)}" data-nav="new=1&poll=${esc(x.slug)}&date=${encodeURIComponent(o.starts_at)}">用這天開活動</a>`) : ""}
      </li>`;
    $app.innerHTML = `
      <div class="card">
        <div class="row"><span class="muted small">${esc(x.group_name)} · 主揪 ${esc(x.creator_name)}</span>${d.canManage ? `<a class="icon-btn" href="?d=${esc(x.slug)}&edit=1" data-nav="d=${esc(x.slug)}&edit=1" aria-label="編輯日期投票" title="編輯日期投票">${PENCIL}</a>` : ""}</div>
        <h1>📅 ${esc(x.title)}</h1>
        ${x.location ? `<div>📍 ${esc(x.location)}</div>` : ""}
        ${x.description ? `<p style="white-space:pre-wrap">${esc(x.description)}</p>` : ""}
        <div class="countdown">${!x.is_open ? "已截止" : x.deadline ? `${left(x.deadline).text}（${fmt(x.deadline)}）` : "選日期中"} · ${d.voterCount} 人已選</div>
      </div>
      <div class="card">
        <div class="title">${x.is_open ? "勾選你可以的日子（可複選）" : "大家可以的日子"}</div>
        <ul class="people" style="margin-top:8px">${d.options.map(optRow).join("")}</ul>
        ${x.is_open ? `<button class="btn line" id="pollSubmit" style="margin-top:10px">送出</button>` : ""}
      </div>
      <div class="stack">
        <button class="btn line" id="lineSharePoll">傳到 LINE</button>
        <button class="btn ghost" id="sharePoll">複製這個日期投票的連結</button>
        ${x.group_code ? `<button class="btn ghost" id="shareGroup">複製群組連結</button>` : ""}
        ${d.canManage ? `<button class="btn ghost" id="togglePoll">${x.closed ? "重新開放選日期" : "截止選日期"}</button>
          <button class="btn danger" id="delPoll">刪除這個日期投票</button>` : ""}
        <a class="btn ghost" href="./" data-nav="">回我的活動台</a>
      </div>`;
    $app.querySelectorAll("[data-opt]").forEach((b) => (b.onclick = () => {
      const id = b.dataset.opt;
      picked.has(id) ? picked.delete(id) : picked.add(id);
      b.classList.toggle("on", picked.has(id));
    }));
    const sub = document.getElementById("pollSubmit");
    if (sub) sub.onclick = async () => {
      sub.disabled = true;
      try { await api("pollVote", { slug, optionIds: [...picked] }); toast("已送出"); await pagePoll(slug); }
      catch (err) { toast(err.message); sub.disabled = false; }
    };
    const pollText = `【${x.title}】哪天可以？請勾選：\n${shareUrl(`d=${x.slug}`)}`;
    document.getElementById("sharePoll").onclick = () => copy(pollText);
    document.getElementById("lineSharePoll").onclick = () => shareLine(pollText);
    const sg = document.getElementById("shareGroup");
    if (sg) sg.onclick = () => copy(`【${x.group_name}】群組活動都在這裡：\n${shareUrl(`g=${x.group_code}`)}`);
    const tg = document.getElementById("togglePoll");
    if (tg) tg.onclick = async () => {
      try { await api("setPollClosed", { slug, closed: !x.closed }); await pagePoll(slug); } catch (err) { toast(err.message); }
    };
    const dp = document.getElementById("delPoll");
    if (dp) dp.onclick = async () => {
      if (!(await askConfirm("刪除後無法復原，確定刪除這個日期投票？", { ok: "刪除", danger: true }))) return;
      try { await api("deletePoll", { slug }); toast("已刪除"); go(""); } catch (err) { toast(err.message); }
    };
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
      if (p.get("e") && p.get("edit")) await pageEdit(p.get("e"));
      else if (p.get("d") && p.get("edit")) await pageEditPoll(p.get("d"));
      else if (p.get("e") && p.get("manage")) await pageManage(p.get("e"));
      else if (p.get("e")) await pageEvent(p.get("e"));
      else if (p.get("g")) await pageGroup(p.get("g"));
      else if (p.get("d")) await pagePoll(p.get("d"));
      else if (p.get("newpoll")) await pageNewPoll();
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
