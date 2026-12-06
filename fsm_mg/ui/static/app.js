/* fsm-mg parameter panel (M8, v0.21). Plain JavaScript, no framework, no build step.
 *
 * Rule: this file holds no business rule. The form comes from the server's form model (/api/form/<kind>,
 * built from fsm_mg/schemas/*.schema.json); every check is done by the server (/api/validate = the engine's
 * own layer 1 + layer 2 + rated_check). The page edits the raw JSON document; the form is a view of it, so
 * comment keys (_*) and unknown keys survive. Fields left empty are absent from the file (= program default).
 */
"use strict";

const TOKEN = document.querySelector('meta[name="fsm-token"]').content;

// renderer registry: one entry per widget of the form model (tests/test_m8_api.py checks it covers
// fsm_mg/ui/formmodel.py WIDGETS)
const WIDGETS = {
  "number": renderNumber,
  "integer": renderNumber,
  "text": renderText,
  "bool": renderBool,
  "select": renderSelect,
  "multicheck": renderMulticheck,
  "chain": renderChain,
  "oneof": renderOneof,
  "event-list": renderEventList,
  "gate-table": renderGateTable,
  "pu-or-symbol": renderPuOrSymbol,
};

const S = {
  version: null, files: [], forms: {}, presets: [], fsm: null,
  cur: null,        // {path, kind, doc, orig, etag, editable, readonly_reason, draft, official, official_etag, draft_path, draft_etag}
  validation: null, tab: "params", vseq: 0, vtimer: null,
};

// ------------------------------------------------------------------ small helpers
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, v);
  }
  for (const c of kids.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
function svg(tag, attrs, ...kids) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v !== undefined && v !== null) el.setAttribute(k, v);
  for (const c of kids.flat()) if (c !== null && c !== undefined) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const fmt = (v) => (typeof v === "string" ? v : JSON.stringify(v));
const esc = (k) => String(k).replace(/~/g, "~0").replace(/\//g, "~1");
const unesc = (k) => k.replace(/~1/g, "/").replace(/~0/g, "~");
function parts(ptr) { return !ptr || ptr === "/" ? [] : ptr.slice(1).split("/").map(unesc); }
function join(base, key) { return (base === "/" ? "" : base) + "/" + esc(key); }
function parent(ptr) { const i = ptr.lastIndexOf("/"); return i <= 0 ? "/" : ptr.slice(0, i); }
function getAt(doc, ptr) {
  let v = doc;
  for (const p of parts(ptr)) { if (v === null || typeof v !== "object") return undefined; v = v[p]; }
  return v;
}
function setAt(doc, ptr, value) {
  const ps = parts(ptr); let v = doc;
  for (const p of ps.slice(0, -1)) { if (!isObj(v[p]) && !Array.isArray(v[p])) v[p] = {}; v = v[p]; }
  v[ps[ps.length - 1]] = value;
}
function delAt(doc, ptr) {
  const ps = parts(ptr); const p = getAt(doc, "/" + ps.slice(0, -1).map(esc).join("/"));
  if (p && typeof p === "object") delete p[ps[ps.length - 1]];
}
function has(doc, ptr) {
  const ps = parts(ptr); const p = getAt(doc, ps.length > 1 ? "/" + ps.slice(0, -1).map(esc).join("/") : "/");
  return !!p && typeof p === "object" && Object.prototype.hasOwnProperty.call(p, ps[ps.length - 1]);
}
function put(el, ...kids) {   // append, skipping null / undefined / false (Element.append would write "null")
  el.append(...kids.flat().filter((x) => x !== null && x !== undefined && x !== false));
  return el;
}
const NUM = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;

function toast(msg, err) {
  const t = document.getElementById("toast");
  t.textContent = msg; t.className = "toast" + (err ? " err" : "");
  clearTimeout(toast.timer); toast.timer = setTimeout(() => t.classList.add("hidden"), err ? 9000 : 3500);
}

async function api(method, path, body) {
  const opt = { method, headers: { "X-FSM-Token": TOKEN } };
  if (body !== undefined) { opt.headers["Content-Type"] = "application/json"; opt.body = JSON.stringify(body); }
  const r = await fetch("/api/" + path, opt);
  let data = null;
  try { data = await r.json(); } catch (e) { data = { error: "bad_response", message: String(e) }; }
  return { status: r.status, ok: r.ok, data };
}

// ------------------------------------------------------------------ editing
const ro = () => !S.cur || !S.cur.editable || S.cur.locked;
function changed(structural) {
  const c = S.cur;
  c.dirty = JSON.stringify(c.doc) !== JSON.stringify(c.orig);
  renderHeader();
  if (structural) renderPanes();
  clearTimeout(S.vtimer);
  S.vtimer = setTimeout(validate, 350);
}
function setValue(ptr, value, structural) {
  if (value === undefined) delAt(S.cur.doc, ptr); else setAt(S.cur.doc, ptr, value);
  changed(structural);
}

// ------------------------------------------------------------------ widgets
function placeholderOf(d) {
  if (d.has_default) return d.default === null ? "默认 null" : "默认 " + fmt(d.default);
  return d.required ? "必填" : "";
}
function renderNumber(d, ptr) {
  const cur = getAt(S.cur.doc, ptr);
  const inp = h("input", { type: "text", inputmode: "decimal", placeholder: placeholderOf(d), "aria-label": d.title,
    value: cur === undefined || cur === null ? "" : typeof cur === "number" ? String(cur) : JSON.stringify(cur),
    disabled: ro() || cur === null });
  // no implicit conversion: anything that is not a number literal goes to the file as a string and the
  // server reports it (design §10.4 #9)
  inp.addEventListener("input", () => {
    const s = inp.value.trim();
    setValue(ptr, s === "" ? undefined : NUM.test(s) ? Number(s) : s);
  });
  const out = [inp];
  if (d.nullable) {
    const cb = h("input", { type: "checkbox", checked: cur === null, disabled: ro() });
    cb.addEventListener("change", () => { setValue(ptr, cb.checked ? null : undefined, true); });
    out.push(h("label", { class: "muted" }, cb, " null"));
  }
  return out;
}
function renderText(d, ptr) {
  const cur = getAt(S.cur.doc, ptr);
  const inp = h("input", { type: "text", class: "wide", placeholder: placeholderOf(d), "aria-label": d.title,
    value: cur === undefined || cur === null ? "" : typeof cur === "string" ? cur : JSON.stringify(cur),
    disabled: ro() || cur === null });
  inp.addEventListener("input", () => setValue(ptr, inp.value === "" ? undefined : inp.value));
  const out = [inp];
  if (d.nullable) {
    const cb = h("input", { type: "checkbox", checked: cur === null, disabled: ro() });
    cb.addEventListener("change", () => setValue(ptr, cb.checked ? null : undefined, true));
    out.push(h("label", { class: "muted" }, cb, " null"));
  }
  return out;
}
function selectOf(d, ptr, values, labelOf) {
  const cur = getAt(S.cur.doc, ptr);
  const present = has(S.cur.doc, ptr);
  const sel = h("select", { disabled: ro(), "aria-label": d.title });
  const unset = d.has_default ? `（未填，默认 ${d.default === null ? "null" : fmt(d.default)}）` : d.required ? "（必填，未填）" : "（未填）";
  sel.append(h("option", { value: "\u0000" }, unset));
  let found = false;
  for (const v of values) {
    const opt = h("option", { value: JSON.stringify(v) }, labelOf ? labelOf(v) : v === null ? "null" : String(v));
    if (present && JSON.stringify(v) === JSON.stringify(cur)) { opt.selected = true; found = true; }
    sel.append(opt);
  }
  if (present && !found) sel.append(h("option", { value: JSON.stringify(cur), selected: true }, `当前值 ${JSON.stringify(cur)}（无效）`));
  if (!present) sel.value = "\u0000";
  sel.addEventListener("change", () => setValue(ptr, sel.value === "\u0000" ? undefined : JSON.parse(sel.value)));
  return sel;
}
function renderBool(d, ptr) { return [selectOf(d, ptr, [true, false])]; }
function renderSelect(d, ptr) {
  return [selectOf(d, ptr, d.enum || (d.const !== undefined ? [d.const] : []),
    (v) => (v === null ? "null（不覆盖 / 用默认规则）" : String(v)))];
}
function renderMulticheck(d, ptr) {
  const cur = getAt(S.cur.doc, ptr);
  const arr = Array.isArray(cur) ? cur : [];
  const box = h("div", { class: "ctl" });
  for (const o of d.options) {
    const cb = h("input", { type: "checkbox", checked: arr.includes(o), disabled: ro() });
    cb.addEventListener("change", () => {
      const now = Array.isArray(getAt(S.cur.doc, ptr)) ? clone(getAt(S.cur.doc, ptr)) : [];
      const next = cb.checked ? [...now.filter((x) => x !== o), o] : now.filter((x) => x !== o);
      setValue(ptr, next.length ? next : undefined, true);
    });
    box.append(h("label", { class: "mono chk" }, cb, " " + o));
  }
  for (const x of arr.filter((x) => !d.options.includes(x))) box.append(h("span", { class: "badge err" }, "无效 " + JSON.stringify(x)));
  return [box];
}
function renderChain(d, ptr) {
  const cur = getAt(S.cur.doc, ptr);
  const arr = Array.isArray(cur) ? cur : [];
  const wrap = h("div", { class: "chain" });
  const ol = h("ol", { class: "chainlist", dataset: { ptr } });
  const put = (next) => setValue(ptr, next, true);
  arr.forEach((a, i) => {
    const li = h("li", { draggable: ro() ? null : "true", class: d.options.includes(a) ? "" : "bad", dataset: { ptr: `${ptr}/${i}` } },
      h("span", { class: "grip", title: "拖动排序" }, "⋮⋮"), h("span", { class: "name" }, typeof a === "string" ? a : JSON.stringify(a)),
      h("button", { class: "small", type: "button", title: "上移", disabled: ro() || i === 0,
        onclick: () => { const n = clone(arr); [n[i - 1], n[i]] = [n[i], n[i - 1]]; put(n); } }, "↑"),
      h("button", { class: "small", type: "button", title: "下移", disabled: ro() || i === arr.length - 1,
        onclick: () => { const n = clone(arr); [n[i + 1], n[i]] = [n[i], n[i + 1]]; put(n); } }, "↓"),
      h("button", { class: "small", type: "button", title: "移出链", disabled: ro(),
        onclick: () => { const n = clone(arr); n.splice(i, 1); put(n); } }, "×"));
    li.addEventListener("dragstart", (e) => { e.dataTransfer.setData("text/plain", String(i)); li.classList.add("dragging"); });
    li.addEventListener("dragend", () => li.classList.remove("dragging"));
    li.addEventListener("dragover", (e) => { e.preventDefault(); li.classList.add("over"); });
    li.addEventListener("dragleave", () => li.classList.remove("over"));
    li.addEventListener("drop", (e) => {
      e.preventDefault(); li.classList.remove("over");
      const from = Number(e.dataTransfer.getData("text/plain"));
      if (!Number.isInteger(from) || from === i) return;
      const n = clone(arr); const [x] = n.splice(from, 1); n.splice(i, 0, x); put(n);
    });
    ol.append(li);
  });
  if (!arr.length) ol.append(h("li", { class: "fallback" }, "（空：本方向只走兜底）"));
  const pool = h("div", { class: "pool" }, h("div", { class: "pt" }, "可用动作（点击加到链尾）"));
  for (const o of d.options) {
    pool.append(h("button", { type: "button", class: "small mono", disabled: ro() || arr.includes(o),
      onclick: () => put([...arr, o]) }, "+ " + o));
  }
  wrap.append(ol, pool);
  return [wrap];
}
function renderPuOrSymbol(d, ptr) {
  const cur = getAt(S.cur.doc, ptr);
  const isSym = typeof cur === "string";
  const sel = h("select", { disabled: ro(), "aria-label": d.title },
    h("option", { value: "" }, "（未填）"), h("option", { value: "#num" }, "数值（pu）"),
    ...d.symbols.map((s) => h("option", { value: s }, s)));
  sel.value = cur === undefined ? "" : isSym ? (d.symbols.includes(cur) ? cur : "") : "#num";
  const inp = h("input", { type: "text", inputmode: "decimal", value: typeof cur === "number" ? String(cur) : isSym && !d.symbols.includes(cur) ? cur : "",
    placeholder: `${d.minimum ?? ""}–${d.maximum ?? ""}`, disabled: ro() || sel.value !== "#num" });
  sel.addEventListener("change", () => {
    if (sel.value === "") setValue(ptr, undefined, true);
    else if (sel.value === "#num") { inp.disabled = false; inp.focus(); }
    else setValue(ptr, sel.value, true);
  });
  inp.addEventListener("input", () => { const s = inp.value.trim(); setValue(ptr, s === "" ? undefined : NUM.test(s) ? Number(s) : s); });
  return [sel, inp];
}
function renderGateTable(d, ptr) {
  const gate = getAt(S.cur.doc, ptr);
  const obj = isObj(gate) ? gate : {};
  const allKeys = d.entries.flatMap((e) => e.keys);
  const entryOf = (k) => d.entries.find((e) => e.keys.includes(k));
  const box = h("div", {});
  const tbl = h("table", { class: "grid" }, h("tr", {}, h("th", {}, "动作@模式"), h("th", {}, "门槛"), h("th", {}, "取值"), h("th", {}, "")));
  for (const k of Object.keys(obj).filter((k) => !k.startsWith("_"))) {
    const e = entryOf(k);
    const kp = join(ptr, k);
    if (!e) {
      tbl.append(h("tr", { dataset: { ptr: kp } }, h("td", { class: "mono" }, k), h("td", { colspan: 2, class: "mono" }, JSON.stringify(obj[k]), h("span", { class: "badge err" }, "无法识别的门槛键")),
        h("td", {}, h("button", { class: "small", type: "button", disabled: ro(), onclick: () => setValue(kp, undefined, true) }, "删除"))));
      continue;
    }
    const keySel = h("select", { class: "mono", disabled: ro() }, ...allKeys.map((x) => h("option", { value: x, selected: x === k, disabled: x !== k && x in obj }, x)));
    keySel.addEventListener("change", () => {      // rename the key, keep the order of the other keys
      const nk = keySel.value; const ne = entryOf(nk); const next = {};
      for (const [kk, vv] of Object.entries(obj)) {
        if (kk !== k) { next[kk] = vv; continue; }
        const v = isObj(vv) ? clone(vv) : {};
        if (ne.field !== e.field && e.field in v) { v[ne.field] = v[e.field]; delete v[e.field]; }
        next[nk] = v;
      }
      setValue(ptr, next, true);
    });
    const fptr = join(kp, e.field);
    const fd = S.form.fields.find((f) => f.pointer === fptr);
    tbl.append(h("tr", { dataset: { ptr: kp } }, h("td", {}, keySel), h("td", { class: "mono" }, `${e.field}（${e.title}）`),
      h("td", { dataset: { ptr: fptr } }, ...(fd ? renderPuOrSymbol(fd, fptr) : [JSON.stringify(obj[k])]), h("div", { class: "errs" })),
      h("td", {}, h("button", { class: "small", type: "button", disabled: ro(), onclick: () => setValue(kp, undefined, true) }, "删除"))));
  }
  box.append(tbl);
  const free = allKeys.filter((k) => !(k in obj));
  const add = h("select", { disabled: ro() || !free.length }, ...free.map((k) => h("option", { value: k }, k)));
  box.append(h("div", { class: "toolbar" }, add, h("button", { type: "button", disabled: ro() || !free.length,
    onclick: () => { const g = isObj(gate) ? clone(gate) : {}; g[add.value] = {}; setValue(ptr, g, true); } }, "+ 添加门槛")));
  return [box];
}

// the template block: preset id | template.json path | inline object (oneOf of the case schema)
function renderOneof(d, ptr) {
  const cur = getAt(S.cur.doc, ptr);
  const optEnum = d.options.find((o) => o.type === "enum");
  const optStr = d.options.find((o) => o.type === "string");
  const optObj = d.options.find((o) => o.type === "object");
  const mode = isObj(cur) ? "object" : typeof cur === "string" && optStr && new RegExp(optStr.pattern).test(cur) ? "string"
    : "enum";
  const box = h("div", {});
  const radios = h("div", { class: "toolbar" });
  const name = "oneof" + ptr;
  const pick = (m) => {
    if (m === mode) return;
    if (mode === "object" && !confirm("切换后将丢弃当前内联模板的内容，确定？")) { renderPanes(); return; }
    if (m === "enum") setValue(ptr, undefined, true);
    else if (m === "string") setValue(ptr, templateFiles()[0] || "template.json", true);
    else {
      const pid = typeof cur === "string" && optEnum.values.includes(cur) ? cur : d.default;
      const p = S.presets.find((x) => x.id === pid);
      const t = { id: pid + "__custom", chain: clone(p.chain), gate: clone(p.gate) };
      if (p.gen_policy_I !== null) t.gen_policy_I = p.gen_policy_I;
      setValue(ptr, t, true);
    }
  };
  for (const [m, o] of [["enum", optEnum], ["string", optStr], ["object", optObj]]) {
    if (!o) continue;
    const r = h("input", { type: "radio", name, checked: m === mode, disabled: ro() });
    r.addEventListener("change", () => pick(m));
    radios.append(h("label", {}, r, " " + (o.title || m)));
  }
  box.append(radios);
  if (mode === "enum") {
    const fd = { ...d, enum: optEnum.values };
    const pid = typeof cur === "string" ? cur : d.default;
    box.append(h("div", { class: "toolbar" }, selectOf(fd, ptr, optEnum.values),
      h("button", { type: "button", disabled: ro(), onclick: () => pick("object") }, "以此预设为基础自定义 →")));
    const p = S.presets.find((x) => x.id === pid);
    if (p) box.append(presetView(p));
  } else if (mode === "string") {
    const inp = h("input", { type: "text", class: "mono", value: cur, disabled: ro() });
    inp.addEventListener("input", () => setValue(ptr, inp.value));
    const list = templateFiles();
    const sel = h("select", { disabled: ro() }, h("option", { value: "" }, "（项目中的 template 文件）"), ...list.map((x) => h("option", { value: x }, x)));
    sel.addEventListener("change", () => { if (sel.value) setValue(ptr, sel.value, true); });
    const target = resolveRel(S.cur.path, cur);
    box.append(h("div", { class: "toolbar" }, inp, sel,
      target && S.files.some((f) => f.path === target) ? h("button", { type: "button", onclick: () => openFile(target) }, "打开 " + target) : h("span", { class: "muted" }, "（文件不在项目目录中）")));
    box.append(h("div", { class: "desc muted" }, "路径相对 case.json 所在目录。模板文件在自己的标签中编辑和保存。"));
  } else {
    box.append(templateEditor(ptr));
  }
  return [box];
}
function presetView(p) {
  const t = h("table", { class: "grid" }, h("tr", {}, h("th", {}, "模式"), h("th", {}, "方向"), h("th", {}, "动作次序（只读）")));
  for (const [m, dirs] of Object.entries(p.chain)) for (const [dir, acts] of Object.entries(dirs))
    t.append(h("tr", {}, h("td", {}, m), h("td", {}, dir), h("td", { class: "mono" }, acts.join(" → "))));
  const g = Object.entries(p.gate).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("; ") || "无";
  return h("div", {}, t, h("div", { class: "desc" }, "门槛：", h("span", { class: "mono" }, g), "；孤网柴发策略：",
    h("span", { class: "mono" }, p.gen_policy_I === null ? "null（用 case 的 gen.policy_I）" : p.gen_policy_I)));
}
function templateFiles() {
  return S.files.filter((f) => f.kind === "template" && !f.draft).map((f) => relFrom(S.cur.path, f.path));
}
function relFrom(fromFile, to) {           // path of `to` relative to the folder of `fromFile` (both project-relative)
  const a = fromFile.split("/").slice(0, -1); const b = to.split("/");
  let i = 0; while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...Array(a.length - i).fill(".."), ...b.slice(i)].join("/");
}
function resolveRel(fromFile, rel) {
  if (typeof rel !== "string") return null;
  const out = fromFile.split("/").slice(0, -1);
  for (const p of rel.replace(/\\/g, "/").split("/")) {
    if (p === "" || p === ".") continue;
    if (p === "..") { if (!out.length) return null; out.pop(); } else out.push(p);
  }
  return out.join("/");
}

// events: one card per event, the fields of its kind (oneOf branch)
function renderEventList(d, ptr) {
  const cur = getAt(S.cur.doc, ptr);
  const arr = Array.isArray(cur) ? cur : [];
  const box = h("div", {});
  const kinds = d.variants.map((v) => v.kind);
  const add = h("select", { disabled: ro() }, ...d.variants.map((v) => h("option", { value: v.kind }, v.kind)));
  box.append(h("div", { class: "toolbar" }, add,
    h("button", { type: "button", disabled: ro(), onclick: () => setValue(ptr, [...clone(arr), { kind: add.value }], true) }, "+ 添加事件"),
    h("span", { class: "muted" }, `共 ${arr.length} 个；顺序不影响计算（程序按 t_h 排序）`)));
  if (d.cross_field && d.cross_field.length) box.append(h("ul", { class: "cross" }, ...d.cross_field.map((x) => h("li", {}, x))));
  box.append(timeline(arr));
  arr.forEach((ev, i) => {
    const ep = `${ptr}/${i}`;
    const kind = isObj(ev) ? ev.kind : undefined;
    const fields = S.form.fields.filter((f) => f.variant === kind && f.pointer.startsWith(ptr + "/*/") && f.key !== "kind");
    const ksel = h("select", { disabled: ro() }, ...kinds.map((k) => h("option", { value: k, selected: k === kind }, k)));
    if (!kinds.includes(kind)) ksel.prepend(h("option", { selected: true }, `无效 kind ${JSON.stringify(kind)}`));
    ksel.addEventListener("change", () => {
      const nk = ksel.value;
      const keep = new Set(S.form.fields.filter((f) => f.variant === nk && f.pointer.startsWith(ptr + "/*/")).map((f) => f.key));
      const old = isObj(ev) ? ev : {};
      const dropped = Object.keys(old).filter((k) => k !== "kind" && !k.startsWith("_") && !keep.has(k));
      if (dropped.length && !confirm(`切换为 ${nk} 将丢弃字段：${dropped.join(", ")}。确定？`)) { renderPanes(); return; }
      const next = { kind: nk };
      for (const [k, v] of Object.entries(old)) if (k !== "kind" && (k.startsWith("_") || keep.has(k))) next[k] = v;
      setValue(ep, next, true);
    });
    const vt = d.variants.find((v) => v.kind === kind);
    const card = h("div", { class: "evcard", dataset: { ptr: ep } },
      h("div", { class: "evh" }, h("span", { class: "idx" }, `#${i}`), ksel, h("span", { class: "muted" }, vt && vt.title !== kind ? vt.title : ""),
        h("span", { class: "sp" }),
        h("button", { class: "small", type: "button", disabled: ro() || i === 0, onclick: () => { const n = clone(arr); [n[i - 1], n[i]] = [n[i], n[i - 1]]; setValue(ptr, n, true); } }, "↑"),
        h("button", { class: "small", type: "button", disabled: ro() || i === arr.length - 1, onclick: () => { const n = clone(arr); [n[i + 1], n[i]] = [n[i], n[i + 1]]; setValue(ptr, n, true); } }, "↓"),
        h("button", { class: "small", type: "button", disabled: ro(), onclick: () => { if (confirm(`删除事件 #${i}？`)) { const n = clone(arr); n.splice(i, 1); setValue(ptr, n, true); } } }, "删除")),
      h("div", { class: "body" }, h("div", { class: "errs" }),
        ...fields.map((f) => fieldRow({ ...f }, ep + "/" + esc(f.key))),
        commentsOf(ep), unknownOf(ep, new Set(["kind", ...fields.map((f) => f.key)]))));
    box.append(card);
  });
  return [box];
}
function timeline(arr) {
  const hours = Number(getAt(S.cur.doc, "/horizon/hours") ?? (S.form.fields.find((f) => f.pointer === "/horizon/hours") || {}).default) || 8760;
  const W = 1000, L = 90, R = 990;
  const x = (t) => L + (R - L) * Math.max(0, Math.min(1, t / hours));
  const g = svg("svg", { class: "timeline", viewBox: "0 0 1000 74", preserveAspectRatio: "none", role: "img", "aria-label": "事件时间轴" },
    svg("text", { x: 4, y: 24, "font-size": 11, fill: "#6b7380" }, "离网事件"),
    svg("text", { x: 4, y: 50, "font-size": 11, fill: "#6b7380" }, "设备事件"),
    svg("line", { x1: L, x2: R, y1: 64, y2: 64, stroke: "#d9dde3" }),
    svg("text", { x: L, y: 72, "font-size": 9, fill: "#6b7380" }, "0 h"),
    svg("text", { x: R - 40, y: 72, "font-size": 9, fill: "#6b7380" }, `${hours} h`));
  arr.forEach((ev, i) => {
    if (!isObj(ev) || typeof ev.t_h !== "number" || typeof ev.dur_h !== "number") return;
    const mode = /islanding$/.test(ev.kind || "");
    const y = mode ? 12 : 38;
    if (ev.kind === "planned_islanding" && typeof ev.prep_h === "number")
      g.append(svg("rect", { x: x(ev.t_h - ev.prep_h), y, width: Math.max(1, x(ev.t_h) - x(ev.t_h - ev.prep_h)), height: 16, fill: "#fff4e0", stroke: "#f0c987" }));
    g.append(svg("rect", { x: x(ev.t_h), y, width: Math.max(2, x(ev.t_h + ev.dur_h) - x(ev.t_h)), height: 16,
      fill: mode ? "#1f5fbf" : "#8e6bbf", opacity: 0.8 }, svg("title", {}, `#${i} ${ev.kind} t=${ev.t_h} h, ${ev.dur_h} h`)));
  });
  return g;
}

// ------------------------------------------------------------------ rows, sections, comments, unknown keys
function fieldRow(d, ptr) {
  const ctl = WIDGETS[d.widget](d, ptr);
  const wide = ["chain", "oneof", "event-list", "gate-table"].includes(d.widget);
  return h("div", { class: "field" + (wide ? " wide" : ""), dataset: { ptr } },
    h("div", { class: "lab" }, d.title, d.required ? h("span", { class: "badge req" }, "必填") : null, h("span", { class: "key" }, ptr)),
    h("div", { class: "ctl" }, ...ctl, d.unit ? h("span", { class: "unit" }, d.unit) : null),
    wide ? null : h("div", { class: "hint" }, rangeText(d), d.description ? h("div", {}, d.description) : null),
    h("div", { class: "errs" }));
}
function rangeText(d) {
  const lo = d.minimum !== undefined ? `≥ ${d.minimum}` : d.exclusiveMinimum !== undefined ? `> ${d.exclusiveMinimum}` : "";
  const hi = d.maximum !== undefined ? `≤ ${d.maximum}` : d.exclusiveMaximum !== undefined ? `< ${d.exclusiveMaximum}` : "";
  return [lo, hi].filter(Boolean).join("，");
}
function commentsOf(ptr) {
  const obj = getAt(S.cur.doc, ptr);
  if (!isObj(obj)) return null;
  const box = h("div", { class: "comments" });
  for (const k of Object.keys(obj).filter((k) => k.startsWith("_"))) {
    const kp = join(ptr, k);
    const v = obj[k];
    const ta = h("textarea", { rows: 1, disabled: ro() || typeof v !== "string" }, typeof v === "string" ? v : JSON.stringify(v));
    ta.addEventListener("input", () => setValue(kp, ta.value));
    box.append(h("div", { class: "cm", dataset: { ptr: kp } }, h("span", { class: "k" }, k), ta,
      h("button", { class: "small", type: "button", disabled: ro(), onclick: () => setValue(kp, undefined, true) }, "删除")));
  }
  box.append(h("button", { class: "link small", type: "button", disabled: ro(), onclick: () => {
    let k = "_note", n = 2; while (k in obj) k = `_note${n++}`;
    setValue(join(ptr, k), "", true);
  } }, "+ 注释（_ 开头的键，程序忽略）"));
  return box;
}
function unknownOf(ptr, known) {
  const obj = getAt(S.cur.doc, ptr);
  if (!isObj(obj)) return null;
  const bad = Object.keys(obj).filter((k) => !k.startsWith("_") && !known.has(k));
  if (!bad.length) return null;
  return h("div", { class: "unknown" }, h("div", {}, "未识别的键（Schema 中没有；保存时原样保留，请删除或运行迁移）："),
    ...bad.map((k) => h("div", { class: "row", dataset: { ptr: join(ptr, k) } }, k + " = " + JSON.stringify(obj[k]),
      h("button", { class: "small", type: "button", disabled: ro(), onclick: () => setValue(join(ptr, k), undefined, true) }, "删除"),
      h("div", { class: "errs" }))));
}
function childrenKeys(ptr) {      // keys the form knows directly under object `ptr` (pointer pattern with '*')
  const pre = ptr === "/" ? "/" : ptr + "/";
  const ks = new Set();
  for (const x of [...S.form.fields.map((f) => f.pointer), ...S.form.sections.map((s) => s.pointer)])
    if (x.startsWith(pre) && x !== ptr) ks.add(unesc(x.slice(pre.length).split("/")[0]));
  return ks;
}
function sectionEl(sec, fields, opts) {
  const ptr = sec.pointer;
  const el = h("section", { class: "sec", dataset: { ptr } },
    h("h3", { onclick: () => el.classList.toggle("collapsed") }, sec.title, h("span", { class: "key" }, ptr === "/" ? "（顶层）" : ptr),
      sec.required ? h("span", { class: "badge req" }, "必填节") : null));
  const body = h("div", { class: "body" });
  if (sec.description) body.append(h("div", { class: "desc" }, sec.description));
  if (sec.cross_field && sec.cross_field.length) body.append(h("ul", { class: "cross" }, ...sec.cross_field.map((x) => h("li", {}, x))));
  body.append(h("div", { class: "errs" }));
  for (const f of fields) {
    if (opts && opts.elsewhere && opts.elsewhere[f.widget]) {
      body.append(h("div", { class: "field", dataset: { ptr: f.pointer } }, h("div", { class: "lab" }, f.title, h("span", { class: "key" }, f.pointer)),
        h("div", { class: "ctl" }, h("button", { type: "button", class: "link", onclick: () => showTab(opts.elsewhere[f.widget]) }, "在“" + TAB_TITLE[opts.elsewhere[f.widget]] + "”页编辑")), h("div", {}), h("div", { class: "errs" })));
      continue;
    }
    body.append(fieldRow(f, f.pointer));
  }
  if (sec.comments) put(body, commentsOf(ptr));
  if (!(opts && opts.bare)) put(body, unknownOf(ptr, childrenKeys(ptr)));
  el.append(body);
  return el;
}
function sectionsUnder(filter, opts) {
  const out = [];
  for (const sec of S.form.sections) {
    if (sec.variant || !filter(sec.pointer)) continue;
    const fields = S.form.fields.filter((f) => !f.variant && parent(f.pointer) === sec.pointer && !isGateLeaf(f.pointer));
    const subsecs = S.form.sections.some((s) => s !== sec && parent(s.pointer) === sec.pointer);
    if (!fields.length && subsecs && !sec.description && !sec.cross_field.length) continue;   // pure container (e.g. chain)
    out.push(sectionEl(sec, fields, opts));
  }
  return out;
}
function isGateLeaf(p) {
  return S.form.fields.some((g) => g.widget === "gate-table" && p.startsWith(g.pointer + "/"));
}
function templateEditor(prefix) {
  const pre = prefix === "/" ? "" : prefix;
  const box = h("div", { class: "chainblock" });
  const secs = sectionsUnder((p) => p === (pre || "/") || p.startsWith(pre + "/"));
  box.append(...secs);
  return box;
}

// ------------------------------------------------------------------ tabs and panes
const TAB_TITLE = { params: "参数", strategy: "运行策略", events: "事件", fsm: "状态机（只读）", json: "JSON 预览" };
function tabsFor() {
  if (!S.cur || !S.cur.doc || !S.form) return ["json"];
  return S.cur.kind === "case" ? ["params", "strategy", "events", "fsm", "json"] : ["strategy", "json"];
}
function showTab(t) {
  S.tab = t;
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("on", b.dataset.tab === t));
  document.querySelectorAll(".pane").forEach((p) => p.classList.toggle("hidden", p.dataset.tab !== t));
  if (t === "json") renderJson();
}
function tabOf(ptr) {
  if (S.cur.kind !== "case") return "strategy";
  if (ptr.startsWith("/template")) return "strategy";
  if (ptr.startsWith("/events")) return "events";
  return "params";
}
function renderPanes() {
  const tabs = document.getElementById("tabs");
  const panes = document.getElementById("panes");
  const y = document.getElementById("main").scrollTop;
  tabs.replaceChildren(); panes.replaceChildren();
  if (!S.cur) { panes.append(h("div", { class: "empty" }, "从左侧选择一个 case.json 或 template.json。")); return; }
  const list = tabsFor();
  if (!list.includes(S.tab)) S.tab = list[0];
  for (const t of list) tabs.append(h("button", { class: "tab", type: "button", role: "tab", dataset: { tab: t }, onclick: () => showTab(t) }, TAB_TITLE[t], h("span", { class: "badge hidden" })));
  const lock = (el) => h("fieldset", { class: "lock", disabled: ro() }, el);
  for (const t of list) {
    const p = h("div", { class: "pane", dataset: { tab: t } });
    if (t === "params") {
      p.append(lock(h("div", {}, ...sectionsUnder((x) => !x.startsWith("/template") && !x.startsWith("/events"),
        { elsewhere: { "oneof": "strategy", "event-list": "events" } }))));
    } else if (t === "strategy") {
      if (S.cur.kind === "case") {
        const d = S.form.fields.find((f) => f.pointer === "/template");
        p.append(lock(sectionEl({ pointer: "/template", title: d.title, description: d.description, cross_field: [] }, [d], { bare: true })));
      } else {
        p.append(lock(templateEditor("/")));
      }
    } else if (t === "events") {
      const d = S.form.fields.find((f) => f.pointer === "/events");
      p.append(lock(h("section", { class: "sec", dataset: { ptr: "/events" } }, h("h3", {}, d.title, h("span", { class: "key" }, "/events")),
        h("div", { class: "body" }, h("div", { class: "errs" }), fieldRow(d, "/events").querySelector(".ctl")))));
      p.append(lock(sectionEl({ pointer: "/", title: "事件叠加", description: null, cross_field: [] },
        S.form.fields.filter((f) => f.pointer === "/max_device_events"), { bare: true })));
    } else if (t === "fsm") {
      p.append(renderFsm());
    } else if (t === "json") {
      p.append(h("div", { class: "toolbar" }, h("button", { type: "button", onclick: renderJson }, "刷新"),
        h("span", { class: "muted" }, "保存时将写入的内容。未改动的值保持文件原样；格式统一为缩进 1。")), h("div", { id: "jsonchanges" }), h("pre", { class: "json", id: "jsonview" }, "…"));
    }
    panes.append(p);
  }
  showTab(S.tab);
  document.getElementById("main").scrollTop = y;
  applyValidation();
}
async function renderJson() {
  const pre = document.getElementById("jsonview");
  if (!pre || !S.cur) return;
  if (!S.cur.doc) { pre.textContent = S.cur.text || ""; return; }
  const r = await api("POST", "format", { path: S.cur.path, doc: S.cur.doc });
  if (!r.ok) { pre.textContent = r.data.message; return; }
  const ch = document.getElementById("jsonchanges");
  const d = r.data;
  ch.replaceChildren();
  if (d.changes) {
    const t = h("table", { class: "grid" }, h("tr", {}, h("th", {}, "字段"), h("th", {}, "原值（磁盘）"), h("th", {}, "新值")));
    for (const c of d.changes) t.append(h("tr", {}, h("td", { class: "mono" }, c.pointer),
      h("td", { class: "mono" }, c.old === undefined ? "（无）" : JSON.stringify(c.old)), h("td", { class: "mono" }, c.new === undefined ? "（删除）" : JSON.stringify(c.new))));
    put(ch, h("div", { class: "desc" }, d.changes.length ? `与磁盘版本相比改动 ${d.changes.length} 处：` : "与磁盘版本相比没有改动。"),
      d.changes.length ? t : null,
      d.reformat ? h("div", { class: "banner info" }, "磁盘文件的排版与统一格式不同：保存后文件字节会变化（内容不变的部分语义相同）。下面按统一格式对比。") : null);
  }
  pre.replaceChildren(...diffLines(d.orig_text ?? "", d.text));
}
function diffLines(a, b) {
  const A = a.split("\n"), B = b.split("\n");
  if (A.length * B.length > 4e6) return [h("span", { class: "same" }, b)];
  const n = A.length, m = B.length, L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = []; let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { out.push(h("span", { class: "same" }, "  " + A[i])); i++; j++; }
    else if (i < n && (j === m || L[i + 1][j] >= L[i][j + 1])) { out.push(h("span", { class: "del" }, "- " + A[i])); i++; }
    else { out.push(h("span", { class: "add" }, "+ " + B[j])); j++; }
  }
  return out;
}

// read-only state machine: structure from /api/fsm (fsm_mg/modes.py), disabled marks from this case
function renderFsm() {
  const f = S.fsm;
  const off = new Set(Array.isArray(getAt(S.cur.doc, "/disabled_rules")) ? getAt(S.cur.doc, "/disabled_rules") : []);
  const pos = { G: [170, 80], I: [570, 80], D: [570, 330], B: [170, 330] };   // layout is presentation only
  const g = svg("svg", { class: "fsm", viewBox: "0 0 740 410", role: "img", "aria-label": "G/I/D/B 状态图" },
    svg("defs", {}, svg("marker", { id: "arr", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto-start-reverse" },
      svg("path", { d: "M0,0 L10,5 L0,10 z", fill: "#4a5568" }))));
  const pairs = {};
  for (const t of f.transitions) (pairs[t.from + t.to] = pairs[t.from + t.to] || []).push(t);
  for (const list of Object.values(pairs)) {
    const [a, b] = [pos[list[0].from], pos[list[0].to]];
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy), ux = dx / len, uy = dy / len;
    const r = 46, bend = 46;                            // curve to the left of the direction: A->B and B->A separate
    const s = [a[0] + ux * r - uy * 14, a[1] + uy * r + ux * 14], e = [b[0] - ux * r - uy * 14, b[1] - uy * r + ux * 14];
    const c = [(s[0] + e[0]) / 2 - uy * bend, (s[1] + e[1]) / 2 + ux * bend];
    const allOff = list.every((t) => off.has(t.id));
    g.append(svg("path", { d: `M${s[0]},${s[1]} Q${c[0]},${c[1]} ${e[0]},${e[1]}`, fill: "none", stroke: allOff ? "#b0b6bf" : "#4a5568",
      "stroke-width": 1.6, "stroke-dasharray": allOff ? "5 4" : null, "marker-end": "url(#arr)" }));
    const lx = (s[0] + e[0]) / 2 - uy * (bend * 0.62), ly = (s[1] + e[1]) / 2 + ux * (bend * 0.62);
    list.forEach((t, k) => g.append(svg("text", { x: lx, y: ly + (k - (list.length - 1) / 2) * 14 + 4, "text-anchor": "middle", "font-size": 12,
      "font-family": "monospace", fill: off.has(t.id) ? "#b0b6bf" : "#1f5fbf", "text-decoration": off.has(t.id) ? "line-through" : null },
    t.id, svg("title", {}, `${t.id} ${t.from}→${t.to}：${t.label}`))));
  }
  for (const st of f.states) {
    const [x, y] = pos[st.id];
    g.append(svg("circle", { cx: x, cy: y, r: 44, fill: "#e8f0fc", stroke: "#1f5fbf", "stroke-width": 2 }),
      svg("text", { x, y: y - 4, "text-anchor": "middle", "font-size": 20, "font-weight": 700, fill: "#1d2430" }, st.id),
      svg("text", { x, y: y + 16, "text-anchor": "middle", "font-size": 12, fill: "#1d2430" }, st.label));
  }
  const tbl = h("table", { class: "grid" }, h("tr", {}, h("th", {}, "规则"), h("th", {}, "转换"), h("th", {}, "触发条件（Step 1 能量层）"),
    h("th", {}, "trigger（modes.py）"), h("th", {}, "本 case 中关闭")));
  for (const t of f.transitions) {
    const cb = h("input", { type: "checkbox", checked: off.has(t.id), disabled: ro() });
    cb.addEventListener("change", () => {
      const now = Array.isArray(getAt(S.cur.doc, "/disabled_rules")) ? clone(getAt(S.cur.doc, "/disabled_rules")) : [];
      const next = cb.checked ? [...now.filter((x) => x !== t.id), t.id] : now.filter((x) => x !== t.id);
      setValue("/disabled_rules", next.length ? next : undefined, true);
    });
    tbl.append(h("tr", { class: off.has(t.id) ? "off" : "" }, h("td", { class: "mono" }, t.id), h("td", { class: "mono" }, `${t.from} → ${t.to}`),
      h("td", {}, t.label), h("td", { class: "muted" }, t.trigger), h("td", {}, cb)));
  }
  return h("div", { class: "fsmwrap" },
    h("div", { class: "banner info" }, `状态机结构只读（${f.source}，格式 ${f.format} v${f.format_version}）。“本 case 中关闭”编辑的是 case 的 disabled_rules，不改变结构。`),
    g, tbl);
}

// ------------------------------------------------------------------ validation display
async function validate() {
  if (!S.cur || !S.cur.doc || !S.cur.kind) return;
  const seq = ++S.vseq;
  const r = await api("POST", "validate", { path: S.cur.path, kind: S.cur.kind, doc: S.cur.doc });
  if (seq !== S.vseq) return;          // a newer edit is being checked
  S.validation = r.ok ? r.data : { error: r.data };
  S.cur.locked = r.ok && r.data.schema_version.status === "newer";
  renderBanners(); renderResults(); applyValidation(); renderHeader();
}
function errMessages() {
  const v = S.validation;
  const out = [];
  if (!v || v.error) return out;
  for (const e of v.schema_errors) {
    let p = e.pointer;
    const m = /^missing required '(.+)'/.exec(e.message) || /^unknown key '(.+)'/.exec(e.message) || /^retired key '(.+)'/.exec(e.message);
    if (m) p = join(p, m[1]);
    out.push({ ptr: p, msg: (e.title ? e.title + "：" : "") + e.message, cross: false });
  }
  for (const e of v.cross_field_errors) for (const p of (e.pointers.length ? e.pointers : ["/"])) out.push({ ptr: p, msg: e.message, cross: true });
  return out;
}
function findEl(ptr) {
  let p = ptr;
  for (;;) {
    const el = [...document.querySelectorAll("[data-ptr]")].find((x) => x.dataset.ptr === p && x.offsetParent !== null)
      || [...document.querySelectorAll("[data-ptr]")].find((x) => x.dataset.ptr === p);
    if (el) return el;
    if (p === "/" || p === "") return null;
    p = parent(p);
  }
}
function applyValidation() {
  document.querySelectorAll(".errs").forEach((e) => e.replaceChildren());
  document.querySelectorAll(".has-err").forEach((e) => e.classList.remove("has-err"));
  const count = {};
  for (const e of errMessages()) {
    let el = findEl(e.ptr);
    if (!el) continue;
    const slotOf = (x) => x.querySelector(":scope > .errs") || x.querySelector(":scope > .body > .errs");
    while (!slotOf(el) && el.parentElement && el.parentElement.closest("[data-ptr]")) {
      el.classList.add("has-err"); el = el.parentElement.closest("[data-ptr]");
    }
    const slot = slotOf(el);
    if (slot && ![...slot.children].some((c) => c.textContent === e.msg)) slot.append(h("div", { class: e.cross ? "x" : "" }, e.msg));
    el.classList.add("has-err");
    const t = tabOf(e.ptr); (count[t] = count[t] || new Set()).add(e.msg);
  }
  document.querySelectorAll(".tab").forEach((b) => {
    const bd = b.querySelector(".badge"); const n = count[b.dataset.tab] ? count[b.dataset.tab].size : 0;
    bd.textContent = n; bd.className = "badge err" + (n ? "" : " hidden");
  });
}
function goto(ptr) {
  showTab(tabOf(ptr));
  const el = findEl(ptr);
  if (!el) return;
  el.closest("section.sec")?.classList.remove("collapsed");
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash");
  const inp = el.querySelector("input,select,textarea"); if (inp && !inp.disabled) inp.focus({ preventScroll: true });
}
function renderResults() {
  const box = document.getElementById("results");
  box.replaceChildren();
  const v = S.validation;
  if (!v) { box.append(h("div", { class: "muted grp" }, "—")); return; }
  if (v.error) { box.append(h("div", { class: "grp" }, h("div", { class: "item err" }, v.error.message))); return; }
  const item = (cls, ptr, msg) => h("button", { class: "item " + cls, type: "button", onclick: () => goto(ptr) }, h("span", { class: "ptr" }, ptr), msg);
  const g1 = h("div", { class: "grp" }, h("h4", {}, `① 单字段（Schema）`, h("span", { class: "badge " + (v.schema_errors.length ? "err" : "ok") }, v.schema_errors.length || "✓")));
  for (const e of v.schema_errors) g1.append(item("err", e.pointer, (e.title ? e.title + "：" : "") + e.message));
  const g2 = h("div", { class: "grp" }, h("h4", {}, "② 跨字段（Python）",
    h("span", { class: "badge " + (!v.cross_field_checked ? "" : v.cross_field_errors.length ? "err" : "ok") }, !v.cross_field_checked ? "未检查" : v.cross_field_errors.length || "✓")));
  if (!v.cross_field_checked) g2.append(h("div", { class: "muted" }, "单字段错误清除后再检查跨字段规则（与 schema validate 相同）。"));
  for (const e of v.cross_field_errors) g2.append(item("err", e.pointers[0] || "/", e.message + (e.pointers.length > 1 ? `（涉及 ${e.pointers.join("、")}）` : "")));
  box.append(g1, g2);
  if (v.rated_check) {
    const rc = v.rated_check;
    const g3 = h("div", { class: "grp" }, h("h4", {}, "③ 铭牌检查 rated_check", h("span", { class: "badge " + (rc.status === "ok" ? "ok" : "warn") }, rc.status === "ok" ? "✓" : rc.status === "warnings" ? rc.warnings.length : "—")));
    if (rc.message) g3.append(h("div", { class: "muted" }, rc.message));
    for (const w of rc.warnings) g3.append(item("warn", "/rated/" + ({ PV: "pv_mw", WIND: "wt_mw", LOAD_IMP: "load_imp_mw", LOAD_NONIMP: "load_non_mw" }[w.element] || ""),
      `${w.element}：曲线最大 ${w.curve_max_mw} MW > 铭牌 ${w.rated_mw} MW` + (w.over_pct !== null ? `（+${w.over_pct}%）` : "") + `，${w.profile}；交付包 C04 将不通过`));
    if (rc.status === "warnings") g3.append(h("div", { class: "muted" }, "警告不阻止保存；带警告的数据不应作为最终交付（docs/upgrade-v0.20.md §2.4）。"));
    box.append(g3);
  }
  if (v.profiles_check) {
    const pc = v.profiles_check;
    const warn = pc.status === "short" || pc.status === "read_error";
    const g4 = h("div", { class: "grp" }, h("h4", {}, "④ 曲线行数 profiles",
      h("span", { class: "badge " + (pc.status === "ok" ? "ok" : warn ? "warn" : "") }, pc.status === "ok" ? "✓" : warn ? "1" : "—")));
    if (pc.status === "ok") g4.append(h("div", { class: "muted" }, `${pc.rows} 行 ≥ 需要 ${pc.needed} 行`));
    else if (warn) g4.append(item("warn", (pc.pointers || ["/profiles"])[0], pc.message + "；运行时会被拒绝"));
    else g4.append(h("div", { class: "muted" }, pc.message));
    if (warn) g4.append(h("div", { class: "muted" }, "提醒不阻止保存（曲线文件可以之后补齐）；补齐前不能运行。"));
    box.append(g4);
  }
  box.append(h("div", { class: v.valid ? "ok" : "muted grp" }, v.valid ? "✓ 可以保存为正式文件" : "不能覆盖正式文件；可另存草稿"));
}
function renderBanners() {
  const b = document.getElementById("banners");
  b.replaceChildren();
  const c = S.cur;
  if (!c) return;
  if (c.parse_error) b.append(h("div", { class: "banner err" }, "JSON 解析失败：" + c.parse_error));
  if (!c.editable && c.readonly_reason) b.append(h("div", { class: "banner info" }, "只读：" + c.readonly_reason));
  if (c.draft) b.append(h("div", { class: "banner warn" }, `这是草稿（正式文件 ${c.official}${c.official_etag ? "" : "，尚不存在"}）。校验通过后点“转正”写入正式文件并删除草稿。`));
  else if (c.draft_etag) b.append(h("div", { class: "banner warn" }, `存在草稿 ${c.draft_path}`, h("button", { type: "button", onclick: () => openFile(c.draft_path) }, "打开草稿")));
  const v = S.validation;
  if (v && !v.error) {
    if (v.schema_version.status === "newer") b.append(h("div", { class: "banner err" }, `文件声明契约版本 ${v.schema_version.declared}，本程序只支持到 ${v.schema_version.supported}：请升级 fsm-mg。页面只读。`));
    const ret = v.schema_errors.filter((e) => e.retired);
    if (ret.length) b.append(h("div", { class: "banner warn" }, `文件含停用键（${ret.map((e) => e.pointer + " " + /'(.+?)'/.exec(e.message)?.[1]).join("、")}）。`,
      h("button", { type: "button", onclick: doMigrate }, "迁移到新文件…")));
  }
}

// ------------------------------------------------------------------ header, file list
function renderHeader() {
  const c = S.cur;
  const el = document.getElementById("curfile");
  el.replaceChildren();
  if (!c) { el.textContent = "未打开文件"; } else {
    put(el, c.path, c.kind ? h("span", { class: "badge" }, c.kind) : null, c.draft ? h("span", { class: "badge warn" }, "草稿") : null,
      !c.editable ? h("span", { class: "badge" }, "只读") : null, c.dirty ? h("span", { class: "dirty" }, " ● 未保存") : null);
    const v = S.validation;
    if (v && !v.error) put(el, h("span", { class: "badge " + (v.schema_version.status === "newer" ? "err" : "ok") },
      `契约 ${v.schema_version.declared ?? "未声明→" + v.schema_version.supported}`));
  }
  const ed = c && c.editable && !c.locked && c.doc;
  const valid = S.validation && S.validation.valid;
  document.getElementById("btn-validate").disabled = !c || !c.doc || !c.kind;
  const save = document.getElementById("btn-save");
  save.disabled = !ed || !valid || (!c.dirty && !c.draft);
  save.textContent = c && c.draft ? "转正（写入正式文件）" : "保存";
  save.title = !valid ? "校验未通过：不能写入正式文件，可另存草稿" : "";
  document.getElementById("btn-draft").disabled = !ed;
  document.getElementById("btn-saveas").disabled = !ed || !valid;
  document.getElementById("btn-migrate").disabled = !c || !c.doc || !c.kind || c.draft;
  document.getElementById("btn-reload").disabled = !c;
}
function renderFiles() {
  const box = document.getElementById("filelist");
  box.replaceChildren();
  const groups = [["case", "case.json", (f) => f.kind === "case" && !f.draft], ["template", "template.json", (f) => f.kind === "template" && !f.draft],
    ["draft", "草稿 *.draft.json", (f) => f.draft], ["batch", "batch.json（只读）", (f) => f.kind === "batch" && !f.draft]];
  const btn = (f) => h("button", { class: "fitem" + (S.cur && S.cur.path === f.path ? " cur" : "") + (f.editable ? "" : " ro"), type: "button",
    title: f.reason || "", onclick: () => openFile(f.path) }, f.path, f.has_draft ? h("span", { class: "badge warn" }, "有草稿") : null);
  for (const [, title, pred] of groups) {
    const fs = S.files.filter(pred);
    if (fs.length) box.append(h("div", { class: "fgroup" }, h("div", { class: "gtitle" }, `${title}（${fs.length}）`), ...fs.map(btn)));
  }
  const rest = S.files.filter((f) => !f.kind && !f.draft);
  if (rest.length) box.append(h("details", { class: "fgroup" }, h("summary", {}, `其他 JSON（${rest.length}，只读）`), ...rest.map(btn)));
}

// ------------------------------------------------------------------ file actions
async function refreshFiles() {
  const r = await api("GET", "files");
  if (r.ok) S.files = r.data;
  renderFiles();
}
async function openFile(path, force) {
  if (!force && S.cur && S.cur.dirty && !confirm("当前文件有未保存的修改，放弃并打开其他文件？")) return;
  const r = await api("GET", "file?path=" + encodeURIComponent(path));
  if (!r.ok) { toast(r.data.message, true); return; }
  const c = r.data;
  S.cur = { ...c, orig: clone(c.doc), dirty: false, locked: false };
  S.form = c.kind && S.forms[c.kind] ? S.forms[c.kind] : null;
  S.validation = null;
  history.replaceState(null, "", "#" + encodeURIComponent(c.path));
  renderFiles(); renderHeader(); renderBanners(); renderPanes(); renderResults();
  if (c.kind !== "batch") validate();      // batch: only on request (layer 2 reads the weather data)
}
async function doSave() {
  const c = S.cur;
  const body = c.draft ? { doc: c.doc, kind: c.kind, etag: c.official_etag, mode: "save", promote_from: c.path }
    : { doc: c.doc, kind: c.kind, etag: c.etag, mode: "save" };
  const path = c.draft ? c.official : c.path;
  const r = await api("PUT", "file?path=" + encodeURIComponent(path), body);
  if (!r.ok) return saveFailed(r);
  toast(c.draft ? `已转正：${r.data.path}（草稿已删除）` : `已保存：${r.data.path}`);
  await refreshFiles();
  if (c.draft) return openFile(r.data.path, true);
  c.etag = r.data.etag; c.orig = clone(c.doc); c.dirty = false;
  S.validation = r.data.validation; renderHeader(); renderResults(); applyValidation();
}
async function doDraft() {
  const c = S.cur;
  const etag = c.draft ? c.etag : c.draft_etag;
  const r = await api("PUT", "file?path=" + encodeURIComponent(c.path), { doc: c.doc, kind: c.kind, etag, mode: "draft" });
  if (!r.ok) return saveFailed(r);
  toast(`已另存草稿：${r.data.path}` + (r.data.validation.valid ? "" : "（校验未通过，正式文件未改动）"));
  await refreshFiles();
  if (c.draft) { c.etag = r.data.etag; c.orig = clone(c.doc); c.dirty = false; renderHeader(); }
  else { c.draft_etag = r.data.etag; c.draft_path = r.data.path; renderBanners(); }
}
async function doSaveAs() {
  const c = S.cur;
  const def = c.path.replace(/(\.draft)?\.json$/, "") + "_copy.json";
  const p = prompt("另存为（项目目录内的相对路径，.json）：", def);
  if (!p) return;
  const r = await api("PUT", "file?path=" + encodeURIComponent(p), { doc: c.doc, kind: c.kind, etag: null, mode: "save" });
  if (!r.ok) return saveFailed(r);
  toast("已另存为 " + r.data.path);
  await refreshFiles();
  await openFile(r.data.path, true);
}
async function doMigrate() {
  const c = S.cur;
  if (c.dirty) { toast("迁移针对磁盘上的文件：请先保存或放弃修改。", true); return; }
  const p = prompt("迁移结果写入新文件（不覆盖原文件）：", c.path.replace(/\.json$/, "") + ".migrated.json");
  if (!p) return;
  const r = await api("POST", "migrate", { path: c.path, kind: c.kind, out: p });
  if (!r.ok) { toast(r.data.message, true); return; }
  const left = r.data.remaining_schema_errors.map((e) => `${e.pointer}: ${e.message}`);
  alert(`已写入 ${r.data.out}\n\n改动：\n${r.data.changes.join("\n") || "（无）"}\n\n迁移后仍存在的错误：\n${left.join("\n") || "（无）"}` +
    (left.some((x) => x.includes("'rated'")) ? "\n\n铭牌值 rated 无法自动迁移，须按 docs/upgrade-v0.20.md 第 2 节补填。" : ""));
  await refreshFiles();
  await openFile(r.data.out, true);
}
function saveFailed(r) {
  if (r.status === 422 && r.data.validation) {
    S.validation = r.data.validation; renderResults(); applyValidation();
    toast(r.data.message, true);
  } else if (r.status === 409) {
    toast(r.data.message + "（可先另存草稿保住修改，再重新载入）", true);
  } else toast(r.data.message || "保存失败", true);
}

// ------------------------------------------------------------------ start
async function init() {
  const [v, fc, ft, pr, fsm] = await Promise.all([api("GET", "version"), api("GET", "form/case"), api("GET", "form/template"),
    api("GET", "presets"), api("GET", "fsm")]);
  if (!v.ok) { toast("无法连接后端：" + v.data.message, true); return; }
  S.version = v.data; S.forms = { case: fc.data, template: ft.data }; S.presets = pr.data; S.fsm = fsm.data;
  document.getElementById("ver").textContent = `v${v.data.program} · 契约 ${v.data.contract_version}`;
  document.getElementById("rootdir").textContent = v.data.dir;
  document.getElementById("btn-validate").addEventListener("click", validate);
  document.getElementById("btn-save").addEventListener("click", doSave);
  document.getElementById("btn-draft").addEventListener("click", doDraft);
  document.getElementById("btn-saveas").addEventListener("click", doSaveAs);
  document.getElementById("btn-migrate").addEventListener("click", doMigrate);
  document.getElementById("btn-reload").addEventListener("click", () => S.cur && openFile(S.cur.path));
  window.addEventListener("beforeunload", (e) => { if (S.cur && S.cur.dirty) { e.preventDefault(); e.returnValue = ""; } });
  await refreshFiles();
  const fromHash = () => {
    const want = decodeURIComponent(location.hash.slice(1));
    if (want && (!S.cur || S.cur.path !== want) && S.files.some((f) => f.path === want)) openFile(want);
  };
  window.addEventListener("hashchange", fromHash);
  fromHash();
}
init();
