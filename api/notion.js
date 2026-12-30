// version: V5.12
// api/notion.js - Vercel Serverless Function
const NOTION_API = "https://api.notion.com/v1";
const DB_ID = "9b73ebba-2aec-49ac-be96-4483360a1456";
const CLIENTS_DB_ID = "7f44768f-64cf-404a-abe1-c153e68b1179";
const TIME_DB_ID = "3790c47d-6782-80ce-bcc8-d55f69b9f893";
const EXPENSE_DB_ID = "3d10c47d67828042b75fd535ceb87018";
const INVOICE_DB_ID = "407f363d-90f8-438a-9f8c-21e836b77a10";   // 小玩_工作室發票（帳本開的發票）

export default async function handler(req, res) {
  // CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Finance-Token");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  // 防止 304 cache(API 資料一定要即時)
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const NOTION_KEY = process.env.NOTION_API_KEY;
  if (!NOTION_KEY) {
    return res.status(500).json({ error: "Missing NOTION_API_KEY" });
  }

  const notionHeaders = {
    "Authorization": `Bearer ${NOTION_KEY}`,
    "Content-Type": "application/json",
    "Notion-Version": "2022-06-28",
  };

  const action = req.query.action;
  const body = req.body;

  try {
    // ── V5.12 帳本密碼 ────────────────────────────────────────────
    // 密碼不存明碼，只存雜湊（PBKDF2），放在「客戶」資料庫的 __finance_pw__ 那筆。
    // 登入成功給一張 30 天的通行證（token），帳本專用的支出／發票／營業稅 actions 要帶這張才給看。
    // 案子清單、更新案子這兩個剪輯助理也在用，所以不擋（擋了剪輯助理會壞）。
    // 還沒設定密碼之前一律放行，跟舊版一樣。
    if (action === "finance-auth" || action === "finance-login" || action === "finance-set-password") {
      const rec = await readFinPw(notionHeaders);
      if (req.method === "GET" && action === "finance-auth") {
        const tok = req.headers["x-finance-token"] || "";
        return res.status(200).json({
          hasPassword: !!rec,
          valid: rec ? await checkFinToken(tok, rec.data, NOTION_KEY) : true,
        });
      }
      if (req.method === "POST" && action === "finance-login") {
        if (!rec) return res.status(400).json({ error: "還沒設定密碼" });
        const ok = await checkFinPw(String((body || {}).password || ""), rec.data);
        if (!ok) { await sleep(600); return res.status(401).json({ error: "密碼不正確" }); }
        return res.status(200).json(await makeFinToken(rec.data, NOTION_KEY));
      }
      if (req.method === "POST" && action === "finance-set-password") {
        const pw = String((body || {}).password || "");
        if (pw.length < 4) return res.status(400).json({ error: "密碼至少 4 個字" });
        if (rec) {
          const ok = await checkFinPw(String((body || {}).oldPassword || ""), rec.data);
          if (!ok) { await sleep(600); return res.status(401).json({ error: "目前的密碼不正確" }); }
        }
        const data = await hashFinPw(pw);
        const props = { "顏色": { rich_text: [{ text: { content: JSON.stringify(data) } }] } };
        const r = rec
          ? await fetch(`${NOTION_API}/pages/${rec.pageId}`, {
              method: "PATCH", headers: notionHeaders, body: JSON.stringify({ properties: props }) })
          : await fetch(`${NOTION_API}/pages`, {
              method: "POST", headers: notionHeaders,
              body: JSON.stringify({ parent: { database_id: CLIENTS_DB_ID }, properties: {
                "客戶名稱": { title: [{ text: { content: FIN_PW_NAME } }] }, ...props,
                "排序": { number: 9997 } } }) });
        const out = await r.json();
        if (out.object === "error") return res.status(500).json({ error: out.message });
        return res.status(200).json(await makeFinToken(data, NOTION_KEY));
      }
    }
    if (FIN_GATED.indexOf(action) >= 0) {
      const rec = await readFinPw(notionHeaders);
      if (rec && !(await checkFinToken(req.headers["x-finance-token"] || "", rec.data, NOTION_KEY))) {
        return res.status(401).json({ error: "需要登入帳本", needLogin: true });
      }
    }

    // ── Debug：看原始欄位名稱 ─────────────────────────────────────
    if (req.method === "GET" && action === "debug") {
      const response = await fetch(`${NOTION_API}/databases/${DB_ID}/query`, {
        method: "POST",
        headers: notionHeaders,
        body: JSON.stringify({ page_size: 1 }),
      });
      const data = await response.json();
      if (data.results && data.results[0]) {
        const keys = Object.keys(data.results[0].properties);
        return res.status(200).json({ fields: keys, sample: data.results[0].properties });
      }
      return res.status(200).json({ error: "no data", raw: data });
    }

    // ── 讀取所有案子 ──────────────────────────────────────────────
    if (req.method === "GET" && (!action || action === "list")) {
      let results = [], cursor = undefined, hasMore = true;
      while (hasMore) {
        const payload = { page_size: 100 };
        if (cursor) payload.start_cursor = cursor;
        const response = await fetch(`${NOTION_API}/databases/${DB_ID}/query`, {
          method: "POST",
          headers: notionHeaders,
          body: JSON.stringify(payload),
        });
        const data = await response.json();
        if (data.object === "error") {
          return res.status(500).json({ error: data.message });
        }
        results = results.concat(data.results || []);
        hasMore = data.has_more;
        cursor = data.next_cursor;
      }
      const projects = results.map(pageToProject).filter(Boolean);
      return res.status(200).json(projects);
    }

    // ── 新增案子 ──────────────────────────────────────────────────
    if (req.method === "POST" && action === "create") {
      const response = await fetch(`${NOTION_API}/pages`, {
        method: "POST",
        headers: notionHeaders,
        body: JSON.stringify({
          parent: { database_id: DB_ID },
          properties: projectToProperties(body),
        }),
      });
      const data = await response.json();
      if (data.object === "error") {
        return res.status(500).json({ error: data.message });
      }
      return res.status(200).json(pageToProject(data));
    }

    // ── 更新案子 ──────────────────────────────────────────────────
    if (req.method === "PATCH" && action === "update") {
      const { notionId, ...project } = body;
      // 剪輯助理存檔時如果沒帶 billing（經紀人在客戶頁填的請款／匯款），先讀回原本的保留下來，避免被洗掉
      if (project.billing === undefined) {
        project.billing = await readExtra(notionId, notionHeaders).then(ex => ex.billing || null).catch(() => null);
      }
      const response = await fetch(`${NOTION_API}/pages/${notionId}`, {
        method: "PATCH",
        headers: notionHeaders,
        body: JSON.stringify({ properties: projectToProperties(project) }),
      });
      const data = await response.json();
      if (data.object === "error") {
        return res.status(500).json({ error: data.message });
      }
      return res.status(200).json(pageToProject(data));
    }

    // ── 客戶頁：經紀人填匯款日 ─────────────────────────────────────
    // 只改「額外資料」裡的 billing.paidDate，其他資料一律不動
    // （已開發票是從帳本的「已開立」「開票日」同步顯示，客戶頁不能改）
    if (req.method === "POST" && action === "client-billing") {
      const { notionId, billing } = body || {};
      if (!notionId || !billing) return res.status(400).json({ error: "缺少 notionId 或 billing" });
      const isDate = v => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
      const paidDate = isDate(billing.paidDate) ? billing.paidDate : "";
      const extra = await readExtra(notionId, notionHeaders);
      extra.billing = { paid: !!paidDate, paidDate };
      const r = await fetch(`${NOTION_API}/pages/${notionId}`, {
        method: "PATCH", headers: notionHeaders,
        body: JSON.stringify({ properties: { "額外資料": { rich_text: chunkJson(extra) } } }),
      });
      const result = await r.json();
      if (result.object === "error") return res.status(400).json({ error: result.message });
      return res.status(200).json({ ok: true, paidDate });
    }

    // ── 刪除案子（封存） ──────────────────────────────────────────
    if (req.method === "DELETE" && action === "delete") {
      const { notionId } = body;
      if (!notionId) return res.status(400).json({ error: "缺少 notionId" });
      const nRes = await fetch(`${NOTION_API}/pages/${notionId}`, {
        method: "PATCH",
        headers: notionHeaders,
        body: JSON.stringify({ archived: true }),
      });
      const nData = await nRes.json();
      if (nData.object === "error" || !nData.archived) {
        console.error("Notion archive failed:", nData);
        return res.status(500).json({ error: nData.message || "Notion archive 失敗", detail: nData });
      }
      return res.status(200).json({ ok: true, archived: true });
    }

    // ── 讀取客戶設定 ──────────────────────────────────────────────
    if (req.method === "GET" && action === "clients") {
      const response = await fetch(`${NOTION_API}/databases/${CLIENTS_DB_ID}/query`, {
        method: "POST",
        headers: notionHeaders,
        body: JSON.stringify({ sorts: [{ property: "排序", direction: "ascending" }] }),
      });
      const data = await response.json();
      if (data.object === "error") return res.status(500).json({ error: data.message });
      const clients = (data.results || []).map(function(page) {
        const p = page.properties;
        return {
          notionId: page.id,
          name: p["客戶名稱"]?.title?.[0]?.plain_text || "",
          color: p["顏色"]?.rich_text?.[0]?.plain_text || "",
          order: p["排序"]?.number ?? 0,
        };
      }).filter(c => c.name && !/^__/.test(c.name));   // __cal_extras__ 這類是設定，不是客戶
      // 同名只回一筆，畫面上就不會看到重複
      const seen = {};
      return res.status(200).json(clients.filter(c => seen[c.name] ? false : (seen[c.name] = true)));
    }

    // ── 刪除單一客戶 ──────────────────────────────────────────────
    if (req.method === "DELETE" && action === "delete-client") {
      const { notionId } = body;
      await fetch(`${NOTION_API}/pages/${notionId}`, {
        method: "PATCH", headers: notionHeaders,
        body: JSON.stringify({ archived: true }),
      });
      return res.status(200).json({ ok: true });
    }

    // ── 儲存全部客戶設定（照名稱更新，不再先刪再建）──────────────
    // 以前是「全部封存再重建」，連續操作時兩次存檔同時跑，就會各建一份 → 客戶重複
    // 現在：已有的客戶直接更新顏色和排序，沒有的才新增，同名多出來的、已移除的才封存
    // ⚠ __cal_extras__、__vat_paid__ 這類 __ 開頭的是設定不是客戶，一律不動
    if (req.method === "POST" && action === "save-clients") {
      const { clients, colors } = body || {};
      const want = (clients || []).filter(Boolean);
      let pages = [], cursor, more = true;
      while (more) {
        const q = { page_size: 100 };
        if (cursor) q.start_cursor = cursor;
        const r = await fetch(`${NOTION_API}/databases/${CLIENTS_DB_ID}/query`, {
          method: "POST", headers: notionHeaders, body: JSON.stringify(q),
        });
        const d = await r.json();
        if (d.object === "error") return res.status(500).json({ error: d.message });
        pages = pages.concat(d.results || []);
        more = d.has_more; cursor = d.next_cursor;
      }
      const nameOf = pg => (pg.properties?.["客戶名稱"]?.title || []).map(b => b.plain_text || "").join("");
      const byName = {};
      pages.sort((a, b) => (a.created_time || "").localeCompare(b.created_time || ""));
      for (const pg of pages) {
        const n = nameOf(pg);
        if (!n || /^__/.test(n)) continue;
        (byName[n] = byName[n] || []).push(pg);
      }
      const archive = id => fetch(`${NOTION_API}/pages/${id}`, {
        method: "PATCH", headers: notionHeaders, body: JSON.stringify({ archived: true }),
      });
      // 逐一處理（sequential 避免 rate limit）
      for (let i = 0; i < want.length; i++) {
        const name = want[i];
        const color = (colors && colors[name]) || "";
        const props = {
          "客戶名稱": { title: [{ text: { content: name } }] },
          "顏色": { rich_text: [{ text: { content: color } }] },
          "排序": { number: i },
        };
        const same = byName[name] || [];
        if (same.length) {
          const keep = same[0];
          const curColor = (keep.properties?.["顏色"]?.rich_text || []).map(b => b.plain_text || "").join("");
          const curOrder = keep.properties?.["排序"]?.number;
          if (curColor !== color || curOrder !== i) {
            await fetch(`${NOTION_API}/pages/${keep.id}`, {
              method: "PATCH", headers: notionHeaders, body: JSON.stringify({ properties: props }),
            });
          }
          for (const dup of same.slice(1)) await archive(dup.id);   // 同名重複的清掉
          delete byName[name];
        } else {
          await fetch(`${NOTION_API}/pages`, {
            method: "POST", headers: notionHeaders,
            body: JSON.stringify({ parent: { database_id: CLIENTS_DB_ID }, properties: props }),
          });
        }
      }
      // 清單裡已經移除的客戶
      for (const n of Object.keys(byName)) for (const pg of byName[n]) await archive(pg.id);
      return res.status(200).json({ ok: true });
    }


    // ── 行事曆額外資料（休假+小玩）──────────────────────────────
    if (req.method === "GET" && action === "get-calendar-extras") {
      const response = await fetch(`${NOTION_API}/databases/${CLIENTS_DB_ID}/query`, {
        method: "POST", headers: notionHeaders,
        body: JSON.stringify({ filter: { property: "客戶名稱", title: { equals: "__cal_extras__" } } }),
      });
      const data = await response.json();
      const page = (data.results || [])[0];
      if (!page) return res.status(200).json({ holidays: [], finnDays: [], divinDays: [], nanaDays: [] });
      try {
        // 合併所有 rich_text block（處理超過 2000 字的情況）
        const fullText = (page.properties["顏色"]?.rich_text || [])
          .map(b => b.plain_text || "").join("");
        return res.status(200).json(JSON.parse(fullText || "{}"));
      } catch(e) { return res.status(200).json({ holidays: [], finnDays: [], divinDays: [], nanaDays: [] }); }
    }

    // ── 儲存行事曆額外資料 ────────────────────────────────────────
    if (req.method === "POST" && action === "save-calendar-extras") {
      const json = JSON.stringify(body);
      // Notion rich_text 每個 block 最多 2000 字，切成多段
      const chunks = [];
      for (let i = 0; i < json.length; i += 1990) {
        chunks.push({ text: { content: json.slice(i, i + 1990) } });
      }
      const listRes = await fetch(`${NOTION_API}/databases/${CLIENTS_DB_ID}/query`, {
        method: "POST", headers: notionHeaders,
        body: JSON.stringify({ filter: { property: "客戶名稱", title: { equals: "__cal_extras__" } } }),
      });
      const listData = await listRes.json();
      const existing = (listData.results || [])[0];
      if (existing) {
        await fetch(`${NOTION_API}/pages/${existing.id}`, {
          method: "PATCH", headers: notionHeaders,
          body: JSON.stringify({ properties: { "顏色": { rich_text: chunks } } }),
        });
      } else {
        await fetch(`${NOTION_API}/pages`, {
          method: "POST", headers: notionHeaders,
          body: JSON.stringify({
            parent: { database_id: CLIENTS_DB_ID },
            properties: {
              "客戶名稱": { title: [{ text: { content: "__cal_extras__" } }] },
              "顏色": { rich_text: chunks },
              "排序": { number: 9999 },
            },
          }),
        });
      }
      return res.status(200).json({ ok: true });
    }

    // ═══════════════════════════════════════════════════════════════
    // ── 工作室支出 actions ─────────────────────────────────────────
    // ═══════════════════════════════════════════════════════════════

    // 讀取所有支出
    if (req.method === "GET" && action === "expense-list") {
      let results = [], cursor = undefined, hasMore = true;
      while (hasMore) {
        const payload = { page_size: 100, sorts: [{ property: "日期", direction: "descending" }] };
        if (cursor) payload.start_cursor = cursor;
        const response = await fetch(`${NOTION_API}/databases/${EXPENSE_DB_ID}/query`, {
          method: "POST",
          headers: notionHeaders,
          body: JSON.stringify(payload),
        });
        const data = await response.json();
        if (data.object === "error") return res.status(400).json({ error: data.message, code: data.code });
        results = results.concat(data.results || []);
        hasMore = data.has_more;
        cursor = data.next_cursor;
      }
      return res.status(200).json(results.map(expensePageToEntry).filter(Boolean));
    }

    // 新增／更新一筆支出
    if (req.method === "POST" && action === "expense-save") {
      const e = body || {};
      const props = expenseToProps(e);
      let result;
      if (e.notionId) {
        const r = await fetch(`${NOTION_API}/pages/${e.notionId}`, {
          method: "PATCH", headers: notionHeaders,
          body: JSON.stringify({ properties: props }),
        });
        result = await r.json();
      } else {
        const r = await fetch(`${NOTION_API}/pages`, {
          method: "POST", headers: notionHeaders,
          body: JSON.stringify({ parent: { database_id: EXPENSE_DB_ID }, properties: props }),
        });
        result = await r.json();
      }
      if (result.object === "error") return res.status(400).json({ error: result.message, code: result.code });
      return res.status(200).json({ ok: true, notionId: result.id });
    }

    // 刪除（封存）一筆支出
    if (req.method === "POST" && action === "expense-delete") {
      const { notionId } = body || {};
      if (!notionId) return res.status(400).json({ error: "Missing notionId" });
      const r = await fetch(`${NOTION_API}/pages/${notionId}`, {
        method: "PATCH", headers: notionHeaders,
        body: JSON.stringify({ archived: true }),
      });
      const result = await r.json();
      if (result.object === "error") return res.status(400).json({ error: result.message });
      return res.status(200).json({ ok: true });
    }

    // ═══════════════════════════════════════════════════════════════
    // ── 發票 actions（帳本用：一張發票一筆，可以涵蓋好幾支案子）────
    // ═══════════════════════════════════════════════════════════════

    // 讀取所有發票
    if (req.method === "GET" && action === "invoice-list") {
      let results = [], cursor = undefined, hasMore = true;
      while (hasMore) {
        const payload = { page_size: 100 };
        if (cursor) payload.start_cursor = cursor;
        const response = await fetch(`${NOTION_API}/databases/${INVOICE_DB_ID}/query`, {
          method: "POST", headers: notionHeaders, body: JSON.stringify(payload),
        });
        const data = await response.json();
        if (data.object === "error") return res.status(400).json({ error: data.message, code: data.code });
        results = results.concat(data.results || []);
        hasMore = data.has_more;
        cursor = data.next_cursor;
      }
      return res.status(200).json(results.map(invoicePageToEntry).filter(Boolean));
    }

    // 新增／更新一張發票
    if (req.method === "POST" && action === "invoice-save") {
      const v = body || {};
      const props = invoiceToProps(v);
      let result;
      if (v.notionId) {
        const r = await fetch(`${NOTION_API}/pages/${v.notionId}`, {
          method: "PATCH", headers: notionHeaders, body: JSON.stringify({ properties: props }),
        });
        result = await r.json();
      } else {
        const r = await fetch(`${NOTION_API}/pages`, {
          method: "POST", headers: notionHeaders,
          body: JSON.stringify({ parent: { database_id: INVOICE_DB_ID }, properties: props }),
        });
        result = await r.json();
      }
      if (result.object === "error") return res.status(400).json({ error: result.message, code: result.code });
      return res.status(200).json({ ok: true, notionId: result.id, id: result.id.replace(/-/g, "") });
    }

    // 刪除（封存）一張發票
    if (req.method === "POST" && action === "invoice-delete") {
      const { notionId } = body || {};
      if (!notionId) return res.status(400).json({ error: "Missing notionId" });
      const r = await fetch(`${NOTION_API}/pages/${notionId}`, {
        method: "PATCH", headers: notionHeaders, body: JSON.stringify({ archived: true }),
      });
      const result = await r.json();
      if (result.object === "error") return res.status(400).json({ error: result.message });
      return res.status(200).json({ ok: true });
    }

    // ── 營業稅繳納紀錄（帳本用）────────────────────────────────────
    // 一年只有六期，不值得另開資料庫，沿用 __cal_extras__ 那招：
    // 在「客戶」資料庫放一筆 __vat_paid__，整包 JSON 塞在「顏色」欄位。
    // 格式：{ "2026-5": "2026-11-09", ... }  key 是「年度-期別序」
    if (req.method === "GET" && action === "vat-get") {
      const response = await fetch(`${NOTION_API}/databases/${CLIENTS_DB_ID}/query`, {
        method: "POST", headers: notionHeaders,
        body: JSON.stringify({ filter: { property: "客戶名稱", title: { equals: "__vat_paid__" } } }),
      });
      const data = await response.json();
      if (data.object === "error") return res.status(400).json({ error: data.message });
      const page = (data.results || [])[0];
      if (!page) return res.status(200).json({});
      try {
        const fullText = (page.properties["顏色"]?.rich_text || [])
          .map(b => b.plain_text || "").join("");
        return res.status(200).json(JSON.parse(fullText || "{}"));
      } catch (e) { return res.status(200).json({}); }
    }

    // 整包覆寫（帳本每次標記都把完整的 map 傳上來）
    if (req.method === "POST" && action === "vat-save") {
      const map = body || {};
      const chunks = chunkJson(map);
      const listRes = await fetch(`${NOTION_API}/databases/${CLIENTS_DB_ID}/query`, {
        method: "POST", headers: notionHeaders,
        body: JSON.stringify({ filter: { property: "客戶名稱", title: { equals: "__vat_paid__" } } }),
      });
      const listData = await listRes.json();
      const existing = (listData.results || [])[0];
      if (existing) {
        await fetch(`${NOTION_API}/pages/${existing.id}`, {
          method: "PATCH", headers: notionHeaders,
          body: JSON.stringify({ properties: { "顏色": { rich_text: chunks } } }),
        });
      } else {
        await fetch(`${NOTION_API}/pages`, {
          method: "POST", headers: notionHeaders,
          body: JSON.stringify({
            parent: { database_id: CLIENTS_DB_ID },
            properties: {
              "客戶名稱": { title: [{ text: { content: "__vat_paid__" } }] },
              "顏色": { rich_text: chunks },
              "排序": { number: 9998 },
            },
          }),
        });
      }
      return res.status(200).json({ ok: true });
    }

    // ═══════════════════════════════════════════════════════════════
    // ── 時間紀錄 actions ───────────────────────────────────────────
    // ═══════════════════════════════════════════════════════════════

    // 讀取所有時間紀錄
    if (req.method === "GET" && action === "time-list") {
      let results = [], cursor = undefined, hasMore = true;
      while (hasMore) {
        const payload = { page_size: 100, sorts: [{ property: "開始", direction: "descending" }] };
        if (cursor) payload.start_cursor = cursor;
        const response = await fetch(`${NOTION_API}/databases/${TIME_DB_ID}/query`, {
          method: "POST",
          headers: notionHeaders,
          body: JSON.stringify(payload),
        });
        const data = await response.json();
        if (data.object === "error") return res.status(400).json({ error: data.message, code: data.code });
        results = results.concat(data.results || []);
        hasMore = data.has_more;
        cursor = data.next_cursor;
      }
      const entries = results.map(timePageToEntry).filter(Boolean);
      return res.status(200).json({ entries });
    }

    // 新增/更新一筆時間紀錄
    if (req.method === "POST" && action === "time-save") {
      const e = body || {};
      const props = entryToProps(e);
      let result;
      if (e.notionId) {
        // 更新
        const r = await fetch(`${NOTION_API}/pages/${e.notionId}`, {
          method: "PATCH",
          headers: notionHeaders,
          body: JSON.stringify({ properties: props }),
        });
        result = await r.json();
      } else {
        // 新增
        const r = await fetch(`${NOTION_API}/pages`, {
          method: "POST",
          headers: notionHeaders,
          body: JSON.stringify({
            parent: { database_id: TIME_DB_ID },
            properties: props,
          }),
        });
        result = await r.json();
      }
      if (result.object === "error") return res.status(400).json({ error: result.message, code: result.code });
      return res.status(200).json({ ok: true, notionId: result.id });
    }

    // 刪除(歸檔)一筆時間紀錄
    if (req.method === "POST" && action === "time-delete") {
      const { notionId } = body || {};
      if (!notionId) return res.status(400).json({ error: "Missing notionId" });
      const r = await fetch(`${NOTION_API}/pages/${notionId}`, {
        method: "PATCH",
        headers: notionHeaders,
        body: JSON.stringify({ archived: true }),
      });
      const result = await r.json();
      if (result.object === "error") return res.status(400).json({ error: result.message });
      return res.status(200).json({ ok: true });
    }

    // 更新某個專案的總時數
    if (req.method === "POST" && action === "time-update-total") {
      const { notionId, totalMinutes } = body || {};
      if (!notionId) return res.status(400).json({ error: "Missing notionId" });
      const r = await fetch(`${NOTION_API}/pages/${notionId}`, {
        method: "PATCH",
        headers: notionHeaders,
        body: JSON.stringify({ properties: { "總時數": { number: totalMinutes || 0 } } }),
      });
      const result = await r.json();
      if (result.object === "error") return res.status(400).json({ error: result.message });
      return res.status(200).json({ ok: true });
    }

    return res.status(404).json({ error: "Not found" });

  } catch (e) {
    return res.status(500).json({ error: e.message, stack: e.stack });
  }
}

// ── Notion page → 你工具的 project 格式 ──────────────────────────
function pageToProject(page) {
  if (!page || !page.properties) return null;
  const p = page.properties;
  function txt(k) {
    try { return (p[k] && p[k].rich_text && p[k].rich_text[0]) ? p[k].rich_text[0].plain_text : (p[k] && p[k].title && p[k].title[0]) ? p[k].title[0].plain_text : ""; }
    catch(e) { return ""; }
  }
  function chk(k) { try { return !!(p[k] && p[k].checkbox); } catch(e) { return false; } }
  function sel(k) { try { return (p[k] && p[k].select) ? p[k].select.name : ""; } catch(e) { return ""; } }
  function dt(k)  { try { return (p[k] && p[k].date) ? p[k].date.start : ""; } catch(e) { return ""; } }
  function num(k) { try { return (p[k] && p[k].number !== null && p[k].number !== undefined) ? p[k].number : ""; } catch(e) { return ""; } }
  // 額外資料可能超過 2000 字被切成好幾段，讀的時候全部接起來
  function txtAll(k) { try { return (p[k] && p[k].rich_text) ? p[k].rich_text.map(function(b){return b.plain_text||"";}).join("") : ""; } catch(e) { return ""; } }

  const pageId = page.id ? page.id.replace(/-/g, "") : "";

  return {
    id: pageId || Math.random().toString(36).slice(2, 9),
    notionId: page.id || "",
    name: txt("專案名稱"),
    client: txt("客戶"),
    airDate: dt("上片日期"),
    status: sel("進度"),
    type: sel("類型"),
    month: txt("工作月份"),
    order: sel("優先順序") || "-",
    length: txt("影片長度"),
    bizLength: txt("業配長度"),
    rush: chk("插單"),
    fee: num("收費"),
    taxCut: chk("扣稅10%"),
    invoice: chk("含稅"),
    invoiced: chk("已開立"),
    invoiceDate: dt("開票日"),
    invoiceNo: txt("發票號碼"),
    invoiceTitle: txt("抬頭"),
    buyerTaxId: txt("買方統編"),
    proxy: chk("代開"),
    feeItems: (function(){try{var r=txtAll("額外資料");if(r)return JSON.parse(r).feeItems||[];}catch(e){}return[];}()),
    costItems: (function(){try{var r=txtAll("額外資料");if(r)return JSON.parse(r).costItems||[];}catch(e){}return[];}()),
    revisions: (function(){try{var r=txtAll("額外資料");if(r)return JSON.parse(r).revisions||[];}catch(e){}return[];}()),
    billing: (function(){try{var r=txtAll("額外資料");if(r)return JSON.parse(r).billing||null;}catch(e){}return null;}()),
    overRate: (function(){try{var r=txtAll("額外資料");if(r){var ex=JSON.parse(r);return ex.overRate!==undefined?ex.overRate:850;}}catch(e){}return 850;}()),
    closed: chk("已結案"),
    note: txt("備註"),
    kanbanPos: num("看板位置") || null,
    editS: dt("剪輯開始"),
    editE: dt("剪輯結束"),
    cut1S: dt("初剪開始"),
    cut1E: dt("初剪結束"),
    cut1Due: dt("初剪交件日"),
    cut1Done: chk("初剪完成"),
    noCut1: chk("無初剪"),
    v1S: dt("ES開始"),
    v1E: dt("ES結束"),
    v1Due: dt("ES交件日"),
    v1Done: chk("ES完成"),
    bizS: dt("業配開始"),
    bizE: dt("業配結束"),
    bizDue: dt("業配交件日"),
    bizDone: chk("業配完成"),
    noBiz: chk("無業配"),
    finalDue: dt("Final截止日"),
    finalDone: chk("Final完成"),
    // V5.10：各階段回饋日期（可不填）
    cut1Fb: dt("初剪客戶回饋日"),
    cut1VFb: dt("初剪廠商回饋日"),
    v1Fb: dt("ES客戶回饋日"),
    v1VFb: dt("ES廠商回饋日"),
    bizFb: dt("業配客戶回饋日"),
    bizVFb: dt("業配廠商回饋日"),
    // V5.11：回饋已收（打勾槓掉）
    cut1FbDone: chk("初剪客戶回饋已收"),
    cut1VFbDone: chk("初剪廠商回饋已收"),
    v1FbDone: chk("ES客戶回饋已收"),
    v1VFbDone: chk("ES廠商回饋已收"),
    bizFbDone: chk("業配客戶回饋已收"),
    bizVFbDone: chk("業配廠商回饋已收"),
  };
}

// ── 你工具的 project 格式 → Notion properties ────────────────────
function projectToProperties(p) {
  function richText(v) { return [{ text: { content: String(v || "") } }]; }
  // Notion 每段 rich_text 最多 2000 字，長的切成多段
  function chunkText(v) { var str = String(v || ""), out = []; for (var i = 0; i < str.length; i += 1990) out.push({ text: { content: str.slice(i, i + 1990) } }); return out.length ? out : [{ text: { content: "" } }]; }
  function date(v) { return v ? { start: v } : null; }

  // 發票資料（帳本填的）：只有傳了這個欄位才寫入
  // 剪輯助理存檔時不會帶這三個欄位，這樣才不會把帳本填好的發票號碼洗掉
  const invoiceProps = {};
  if (p.invoiceNo !== undefined)    invoiceProps["發票號碼"] = { rich_text: richText(p.invoiceNo || "") };
  if (p.invoiceTitle !== undefined) invoiceProps["抬頭"]     = { rich_text: richText(p.invoiceTitle || "") };
  if (p.buyerTaxId !== undefined)   invoiceProps["買方統編"] = { rich_text: richText(p.buyerTaxId || "") };
  if (p.proxy !== undefined)        invoiceProps["代開"]     = { checkbox: !!p.proxy };

  // V5.10 回饋日期：只有傳了這個欄位才寫入，其他工具存檔不會把它洗掉
  const fbProps = {};
  [["cut1Fb","初剪客戶回饋日"],["cut1VFb","初剪廠商回饋日"],["v1Fb","ES客戶回饋日"],["v1VFb","ES廠商回饋日"],["bizFb","業配客戶回饋日"],["bizVFb","業配廠商回饋日"]]
    .forEach(function (x) { if (p[x[0]] !== undefined) fbProps[x[1]] = { date: date(p[x[0]]) }; });
  // V5.11 回饋已收：同樣只有傳了才寫入
  [["cut1FbDone","初剪客戶回饋已收"],["cut1VFbDone","初剪廠商回饋已收"],["v1FbDone","ES客戶回饋已收"],["v1VFbDone","ES廠商回饋已收"],["bizFbDone","業配客戶回饋已收"],["bizVFbDone","業配廠商回饋已收"]]
    .forEach(function (x) { if (p[x[0]] !== undefined) fbProps[x[1]] = { checkbox: !!p[x[0]] }; });

  return {
    ...invoiceProps,
    ...fbProps,
    "專案名稱": { title: richText(p.name) },
    "客戶":      { rich_text: richText(p.client) },
    "上片日期":  { date: date(p.airDate) },
    "進度":      { select: p.status ? { name: p.status } : null },
    "類型":      { select: p.type ? { name: p.type } : null },
    "工作月份":  { rich_text: richText(p.month || "") },
    "優先順序":  { select: p.order && p.order !== "-" ? { name: p.order } : null },
    "影片長度":  { rich_text: richText(p.length || "") },
    "業配長度":  { rich_text: richText(p.bizLength || "") },
    "插單":      { checkbox: !!p.rush },
    "收費":      { number: Number(p.fee) || null },
    "支出":      { number: Number((p.costItems || []).reduce(function(s, x) { return s + (Number(x.amount) || 0); }, 0)) || null },
    "扣稅10%":   { checkbox: !!p.taxCut },
    "含稅":      { checkbox: !!p.invoice },
    "已開立":    { checkbox: !!p.invoiced },
    "開票日":    { date: date(p.invoiceDate) },
    "已結案":    { checkbox: !!p.closed },
    "備註":      { rich_text: richText(p.note || "") },
    "看板位置":  { number: p.kanbanPos !== null && p.kanbanPos !== undefined ? p.kanbanPos : null },
    "剪輯開始":  { date: date(p.editS) },
    "剪輯結束":  { date: date(p.editE) },
    "初剪開始":  { date: date(p.cut1S) },
    "初剪結束":  { date: date(p.cut1E) },
    "初剪交件日":{ date: date(p.cut1Due) },
    "初剪完成":  { checkbox: !!p.cut1Done },
    "無初剪":    { checkbox: !!p.noCut1 },
    "ES開始":    { date: date(p.v1S) },
    "ES結束":    { date: date(p.v1E) },
    "ES交件日":  { date: date(p.v1Due) },
    "ES完成":    { checkbox: !!p.v1Done },
    "業配開始":  { date: date(p.bizS) },
    "業配結束":  { date: date(p.bizE) },
    "業配交件日":{ date: date(p.bizDue) },
    "業配完成":  { checkbox: !!p.bizDone },
    "無業配":    { checkbox: !!p.noBiz },
    "Final截止日":{ date: date(p.finalDue) },
    "Final完成":   { checkbox: !!p.finalDone },
    "額外資料":  { rich_text: chunkText(JSON.stringify({feeItems:p.feeItems||[],costItems:p.costItems||[],revisions:p.revisions||[],billing:p.billing||null,overRate:p.overRate!==undefined?p.overRate:850})) },
  };
}

// ── 額外資料 helper（客戶頁請款／匯款用）────────────────────────
// 讀出某個案子目前的「額外資料」JSON（超過 2000 字會被切段，全部接起來）
async function readExtra(notionId, headers) {
  const r = await fetch(`${NOTION_API}/pages/${notionId}`, { headers });
  const page = await r.json();
  if (page.object === "error") throw new Error(page.message);
  const raw = ((page.properties && page.properties["額外資料"] && page.properties["額外資料"].rich_text) || [])
    .map(b => b.plain_text || "").join("");
  try { return raw ? JSON.parse(raw) : {}; } catch (e) { return {}; }
}

function chunkJson(obj) {
  const str = JSON.stringify(obj), out = [];
  for (let i = 0; i < str.length; i += 1990) out.push({ text: { content: str.slice(i, i + 1990) } });
  return out.length ? out : [{ text: { content: "" } }];
}

// ── 發票 helper ───────────────────────────────────────────────────
// 「關聯案子」存的是案子 id（不含 -），多支用逗號隔開
function invoicePageToEntry(page) {
  if (!page || !page.properties) return null;
  const p = page.properties;
  const all = k => ((p[k] && (p[k].rich_text || p[k].title)) || []).map(b => b.plain_text || "").join("");
  const num = k => (p[k] && p[k].number !== null && p[k].number !== undefined) ? p[k].number : 0;
  const dt = k => (p[k] && p[k].date) ? p[k].date.start : "";
  return {
    id: page.id ? page.id.replace(/-/g, "") : "",
    notionId: page.id || "",
    no: all("發票號碼"),
    date: dt("開票日"),
    net: num("未稅金額"),
    buyerTitle: all("買方抬頭"),
    buyerVat: all("買方統編"),
    buyerMail: all("買方信箱"),
    note: all("內容"),
    projectIds: all("關聯案子").split(",").map(s => s.trim()).filter(Boolean),
  };
}

function invoiceToProps(v) {
  const richText = s => [{ text: { content: String(s || "") } }];
  const ids = (v.projectIds || []).join(","), chunks = [];
  for (let i = 0; i < ids.length; i += 1990) chunks.push({ text: { content: ids.slice(i, i + 1990) } });
  return {
    "發票號碼": { title: richText(v.no || "") },
    "開票日":   { date: v.date ? { start: v.date } : null },
    "未稅金額": { number: Number(v.net) || 0 },
    "買方抬頭": { rich_text: richText(v.buyerTitle || "") },
    "買方統編": { rich_text: richText(v.buyerVat || "") },
    "買方信箱": { rich_text: richText(v.buyerMail || "") },
    "內容":     { rich_text: richText(v.note || "") },
    "關聯案子": { rich_text: chunks.length ? chunks : richText("") },
  };
}

// ── 工作室支出 helper ─────────────────────────────────────────────
function expensePageToEntry(page) {
  if (!page || !page.properties) return null;
  const p = page.properties;
  function txt(k) { try { return (p[k] && p[k].rich_text && p[k].rich_text[0]) ? p[k].rich_text[0].plain_text : (p[k] && p[k].title && p[k].title[0]) ? p[k].title[0].plain_text : ""; } catch(e) { return ""; } }
  function chk(k) { try { return !!(p[k] && p[k].checkbox); } catch(e) { return false; } }
  function sel(k) { try { return (p[k] && p[k].select) ? p[k].select.name : ""; } catch(e) { return ""; } }
  function dt(k)  { try { return (p[k] && p[k].date) ? p[k].date.start : ""; } catch(e) { return ""; } }
  function num(k) { try { return (p[k] && p[k].number !== null && p[k].number !== undefined) ? p[k].number : 0; } catch(e) { return 0; } }
  return {
    id: page.id ? page.id.replace(/-/g, "") : "",
    notionId: page.id || "",
    name: txt("項目"),
    date: dt("日期"),
    amount: num("金額"),
    account: sel("科目") || "其他",
    unit: sel("事業別") || "共同",      // 小玩／暖暖／占卜／共同
    hasInvoice: chk("有發票"),
    invoiceNo: txt("發票號碼"),
    project: txt("關聯案子"),
    note: txt("備註"),
  };
}

function expenseToProps(e) {
  const richText = s => [{ text: { content: String(s || "") } }];
  return {
    "項目":     { title: richText(e.name) },
    "日期":     { date: e.date ? { start: e.date } : null },
    "金額":     { number: Number(e.amount) || 0 },
    "科目":     { select: e.account ? { name: e.account } : null },
    "事業別":   { select: e.unit ? { name: e.unit } : null },
    "有發票":   { checkbox: !!e.hasInvoice },
    "發票號碼": { rich_text: richText(e.invoiceNo || "") },
    "關聯案子": { rich_text: richText(e.project || "") },
    "備註":     { rich_text: richText(e.note || "") },
  };
}

// ── 時間紀錄 helper ───────────────────────────────────────────────
function timePageToEntry(page) {
  if (!page || !page.properties) return null;
  const p = page.properties;
  function txt(k) { try { return (p[k] && p[k].rich_text && p[k].rich_text[0]) ? p[k].rich_text[0].plain_text : (p[k] && p[k].title && p[k].title[0]) ? p[k].title[0].plain_text : ""; } catch(e) { return ""; } }
  function sel(k) { try { return (p[k] && p[k].select) ? p[k].select.name : ""; } catch(e) { return ""; } }
  function dt(k)  { try { return (p[k] && p[k].date) ? p[k].date.start : ""; } catch(e) { return ""; } }
  function num(k) { try { return (p[k] && p[k].number !== null && p[k].number !== undefined) ? p[k].number : 0; } catch(e) { return 0; } }
  return {
    id: page.id ? page.id.replace(/-/g, "") : "",
    notionId: page.id || "",
    name: txt("名稱"),
    startAt: dt("開始") ? new Date(dt("開始")).getTime() : 0,
    endAt: dt("結束") ? new Date(dt("結束")).getTime() : 0,
    durMin: num("時長分"),
    pauseTotal: num("暫停分") * 60000, // Notion 存「暫停分」,轉成毫秒
    client: txt("客戶"),
    projectLabel: txt("專案"),
    stage: sel("階段") || "其他",
    note: txt("備註"),
    workDay: txt("工作日"),
  };
}

function entryToProps(e) {
  const richText = s => [{ type: "text", text: { content: String(s || "") } }];
  const props = {
    "名稱": { title: richText(e.name || `${e.client || ""} · ${e.projectLabel || ""}`) },
    "客戶": { rich_text: richText(e.client) },
    "專案": { rich_text: richText(e.projectLabel) },
    "階段": { select: e.stage ? { name: e.stage } : null },
    "備註": { rich_text: richText(e.note) },
    "時長分": { number: Number(e.durMin) || 0 },
    "暫停分": { number: Math.round((Number(e.pauseTotal) || 0) / 60000) },
    "工作日": { rich_text: richText(e.workDay || "") },
  };
  if (e.startAt) props["開始"] = { date: { start: new Date(e.startAt).toISOString() } };
  if (e.endAt) props["結束"] = { date: { start: new Date(e.endAt).toISOString() } };
  return props;
}

// ── V5.12 帳本密碼 helper ─────────────────────────────────────────
const FIN_PW_NAME = "__finance_pw__";
const FIN_GATED = ["expense-list", "expense-save", "expense-delete",
  "invoice-list", "invoice-save", "invoice-delete", "vat-get", "vat-save"];
const FIN_TOKEN_DAYS = 30;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const enc = new TextEncoder();
const toHex = buf => Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
function sameStr(a, b) {
  a = String(a); b = String(b);
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
async function readFinPw(headers) {
  const r = await fetch(`${NOTION_API}/databases/${CLIENTS_DB_ID}/query`, {
    method: "POST", headers,
    body: JSON.stringify({ filter: { property: "客戶名稱", title: { equals: FIN_PW_NAME } } }),
  });
  const d = await r.json();
  const page = (d.results || [])[0];
  if (!page) return null;
  try {
    const raw = (page.properties["顏色"]?.rich_text || []).map(b => b.plain_text || "").join("");
    const data = JSON.parse(raw || "{}");
    if (!data.salt || !data.hash) return null;
    return { pageId: page.id, data };
  } catch (e) { return null; }
}
async function pbkdf2(pw, saltHex, iter) {
  const key = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  const salt = new Uint8Array(saltHex.match(/../g).map(h => parseInt(h, 16)));
  return toHex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, key, 256));
}
async function hashFinPw(pw) {
  const salt = toHex(crypto.getRandomValues(new Uint8Array(16)));
  const iter = 150000;
  return { v: 1, salt, iter, hash: await pbkdf2(pw, salt, iter) };
}
async function checkFinPw(pw, data) {
  if (!pw) return false;
  return sameStr(await pbkdf2(pw, data.salt, data.iter || 150000), data.hash);
}
async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
// 通行證綁住目前的密碼雜湊：改密碼之後，舊的通行證全部失效
async function makeFinToken(data, secret) {
  const exp = Date.now() + FIN_TOKEN_DAYS * 86400000;
  return { token: exp + "." + await hmac(secret, exp + ":" + data.hash), exp };
}
async function checkFinToken(tok, data, secret) {
  const m = String(tok || "").match(/^(\d+)\.([0-9a-f]{64})$/);
  if (!m || Number(m[1]) < Date.now()) return false;
  return sameStr(await hmac(secret, m[1] + ":" + data.hash), m[2]);
}
