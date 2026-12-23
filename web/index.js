import Alpine from "/vendor/alpine.esm.js";
import dayjs from "/vendor/dayjs.esm.js";
import { EventSourceParserStream } from "/vendor/eventsource-stream.esm.js";

/* ---------- 请求与登录态 ---------- */
const SESSION_KEY = "chatgpt2api_session";
// 页面切换会重建整个组件（当前会话、正在生成的卡片都会丢），记住最后打开的会话，
// 回到创作台时自动接着打开并恢复轮询。
const LAST_CHAT_KEY = "chatgpt2api_last_chat";
// 整轮重生成进行中的轮次，避免连点重复提交
const retryingTurns = new Set();

/* ---------- 本地缓存：会话与缩略图存进 IndexedDB，打开历史先读本地 ---------- */
const CACHE_DB = "chatgpt2api_cache";
const localImages = new Map();   // 图片地址 → 本地 blob 地址，命中就不再走网络
const IMAGE_CACHE_LIMIT = 600;   // 最多缓存多少张缩略图，防止把手机空间吃满
const cacheStore = (() => {
  let opening;
  const open = () => {
    if (opening) return opening;
    opening = new Promise((resolve) => {
      try {
        if (!("indexedDB" in window)) return resolve(null);
        const request = indexedDB.open(CACHE_DB, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          ["conversations", "images", "meta"].forEach((name) => {
            if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
          });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return opening;
  };
  const run = async (store, mode, action) => {
    const db = await open();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const request = action(db.transaction(store, mode).objectStore(store));
        request.onsuccess = () => resolve(request.result ?? null);
        request.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  };
  return {
    get: (key, store = "conversations") => run(store, "readonly", (s) => s.get(key)),
    put: (key, value, store = "conversations") => run(store, "readwrite", (s) => s.put(value, key)),
    del: (key, store = "conversations") => run(store, "readwrite", (s) => s.delete(key)),
    count: (store = "images") => run(store, "readonly", (s) => s.count()),
    clear: () => Promise.all(["conversations", "images", "meta"].map((store) => run(store, "readwrite", (s) => s.clear()))),
  };
})();

/**
 * 移动端禁止整页缩放。iOS Safari 会忽略 viewport 里的 maximum-scale / user-scalable，
 * 光靠 <meta> 和输入框 16px 只能防"聚焦放大"，防不住双指捏合；这里拦掉 Safari 的
 * gesture 事件和双指 touchmove。单指滑动、滚动、内部查看器的手势都不受影响。
 */
const lockPageZoom = () => {
  const blockPinch = (event) => {
    if (!event.touches || event.touches.length < 2) return;
    if (event.cancelable) event.preventDefault();
  };
  ["gesturestart", "gesturechange", "gestureend"].forEach((name) => {
    document.addEventListener(name, (event) => { if (event.cancelable) event.preventDefault(); }, { passive: false });
  });
  document.addEventListener("touchmove", blockPinch, { passive: false });
  // 双击缩放只在触屏设备上拦，桌面上双击选词要保留
  if (window.matchMedia("(pointer: coarse)").matches) {
    document.addEventListener("dblclick", (event) => {
      if (event.cancelable && event.target.closest && !event.target.closest(".lightbox")) event.preventDefault();
    }, { passive: false });
  }
};
lockPageZoom();

const session = {
  get: () => JSON.parse(localStorage.getItem(SESSION_KEY)),
  set: (value) => localStorage.setItem(SESSION_KEY, JSON.stringify(value)),
  clear: () => localStorage.removeItem(SESSION_KEY),
};

const DRAFT_KEY = "chatgpt2api_draft";
const draft = {
  get: () => { try { return JSON.parse(localStorage.getItem(DRAFT_KEY)); } catch { return null; } },
  set: (value) => localStorage.setItem(DRAFT_KEY, JSON.stringify(value)),
  clear: () => localStorage.removeItem(DRAFT_KEY),
};

function errorText(value) {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  return typeof value.message === "string" ? value.message : errorText(value.error);
}

/**
 * 浏览器层面的连接失败（服务器重启、网络切换、连接被中间层掐断）只有英文的
 * "Failed to fetch"，对使用者毫无信息量。统一翻译成能照着操作的提示。
 */
const NETWORK_FAILURE = /failed to fetch|networkerror|load failed|net::err|network error/i;
function networkText(error) {
  const text = typeof error === "string" ? error : error?.message || "";
  if (NETWORK_FAILURE.test(text) || text === "TypeError") return "网络中断，未确认是否已提交；稍后点重新生成即可";
  return text || "请求失败";
}

/* ---------- 前端运行参数 ---------- */
// 默认值只是兜底；登录后从 /api/runtime 读环境和面板配置，避免把节奏写死在代码里。
const uiConfig = { taskPollSecs: 3, taskSaveSecs: 5, httpTimeoutSecs: 30, httpLongTimeoutSecs: 120, taskQueryTimeoutSecs: 15 };

async function send(path, { method = "GET", body, headers = {}, key = session.get()?.key, signal, timeout } = {}) {
  const json = body !== undefined && !(body instanceof FormData);
  const httpMethod = method.toUpperCase();
  // 查询与对话保存是可安全重试的请求；生图/上传类 POST 不自动重试，避免重复提交。
  const retryable = httpMethod === "GET" || httpMethod === "PATCH";
  const retryStatuses = [502, 503, 504, 520];
  // 超时按接口分档：轮询要短、普通查询其次、生图提交留足窗口。没有超时的请求一挂住，页面状态就永远停在"加载中"。
  // 只有“查询任务状态”的 GET 用 15 秒短超时；提交生图（POST /api/tasks/...）必须用长超时，
  // 否则 Hostless 慢的时候提交还没返回就被判成“请求超时”，卡片直接报错。
  const timeoutMs = timeout ?? (httpMethod === "GET" && path.startsWith("/api/tasks") ? uiConfig.taskQueryTimeoutSecs * 1000 : retryable ? uiConfig.httpTimeoutSecs * 1000 : uiConfig.httpLongTimeoutSecs * 1000);
  let lastResponse = null;
  let lastError = null;
  for (let attempt = 0; attempt < (retryable ? 3 : 1); attempt++) {
    const controller = signal ? null : new AbortController();
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : 0;
    try {
      const response = await fetch(path, {
        method,
        signal: signal || controller.signal,
        headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(json ? { "Content-Type": "application/json" } : {}), ...headers },
        body: json ? JSON.stringify(body) : body,
      });
      clearTimeout(timer);
      if (response.status === 401 && path !== "/auth/login") {
        session.clear();
        location.replace("/login");
        return new Promise(() => {});
      }
      if (retryable && retryStatuses.includes(response.status) && attempt < 2) {
        lastResponse = response;
        await sleep(400 * (attempt + 1));
        continue;
      }
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(errorText(payload.detail) || errorText(payload.error) || payload.message || `请求失败（${response.status}）`);
      }
      return response;
    } catch (error) {
      clearTimeout(timer);
      lastError = controller?.signal.aborted ? new Error("请求超时，请稍后重试") : error;
      if (!retryable || attempt === 2 || signal?.aborted) throw lastError;
      await sleep(400 * (attempt + 1));
    }
  }
  if (lastResponse) throw new Error(`请求失败（${lastResponse.status}）`);
  throw lastError;
}

/** 发送请求并解析 JSON 响应；options 支持 method / body / headers / key / signal。 */
async function api(path, options) {
  return (await send(path, options)).json();
}

/** 获取二进制响应，用于音频与压缩包下载。 */
api.blob = async (path, options) => (await send(path, options)).blob();

/** 以 SSE 方式读取流式响应，逐条回调解析后的事件。 */
api.stream = async (path, body, onEvent) => {
  const response = await send(path, { method: "POST", body });
  const reader = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream()).getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done || value.data === "[DONE]") return;
    const event = JSON.parse(value.data);
    if (event.error) throw new Error(errorText(event.error));
    onEvent(event);
  }
};

/** 把 /api/runtime 的秒数映射到 uiConfig；任一值非法就保留兜底默认。 */
const runtimeFields = { task_poll_secs: "taskPollSecs", task_save_secs: "taskSaveSecs", http_timeout_secs: "httpTimeoutSecs", http_long_timeout_secs: "httpLongTimeoutSecs", task_query_timeout_secs: "taskQueryTimeoutSecs" };
const loadRuntime = () => api("/api/runtime").then((result) => {
  Object.entries(runtimeFields).forEach(([remote, local]) => {
    const seconds = Number(result?.[remote]);
    if (Number.isFinite(seconds) && seconds > 0) uiConfig[local] = seconds;
  });
}).catch(() => {});
// 登录页没有会话，别在这里触发 401 跳转；登录后每次进页面都会拉一次。
if (session.get()?.key) loadRuntime();

/* ---------- 通用函数与组件 ---------- */
/* ---------- 格式化 ---------- */
const fmtTime = (value) => value ? dayjs(value).format("YYYY-MM-DD HH:mm:ss") : "—";
const fmtShort = (value) => value ? dayjs(value).format("MM-DD HH:mm") : "—";
const fmtNumber = (value) => new Intl.NumberFormat("zh-CN").format(value);

function fmtBytes(bytes) {
  const index = bytes === 0 ? 0 : Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), 4);
  return `${new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 }).format(bytes / 1024 ** index)} ${["B", "KB", "MB", "GB", "TB"][index]}`;
}

function fmtDuration(ms) {
  if (typeof ms !== "number") return "—";
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60000)}m ${Math.floor(ms % 60000 / 1000)}s`;
}

/* ---------- 文件与下载 ---------- */
const readDataUrl = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(file);
});

/**
 * 参考图缩略版：只给会话记录和草稿用。
 * 原图 base64 会写进 messages，几 MB 一张，每次对账都要整条会话重写；
 * 这里压到最长边 768、JPEG 0.78，通常 60–100KB：既能在记录里看清参考图，
 * 又保留了“复用这一轮”拿去做图时够用的清晰度。
 */
const downscale = (src, max = 768) => new Promise((resolve) => {
  const image = new Image();
  image.onload = () => {
    try {
      const scale = Math.min(1, max / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", 0.78));
    } catch {
      resolve(src);
    }
  };
  image.onerror = () => resolve(src);
  image.src = src;
});

/* ---------- 参考图改为上传服务器拿短地址 ----------
   以前把参考图压成 base64 直接塞进会话记录，一条记录动辄几百 KB：
   列表、打开会话、落库都在为这些 base64 付流量。现在只存 /api/uploads/xxx 这种短地址。 */
const isUploadUrl = (url) => typeof url === "string" && url.startsWith("/api/uploads/");
const mediaBlobs = new Map();
const mediaLoading = new Map();

/** 带登录态取图：<img src> 不会带 Authorization，所以这里拉成 Blob 再给页面用。 */
async function fetchMediaBlob(url) {
  if (mediaBlobs.has(url)) return mediaBlobs.get(url);
  if (mediaLoading.has(url)) return mediaLoading.get(url);
  const task = (async () => (await send(url)).blob())().then((blob) => {
    mediaBlobs.set(url, blob);
    return blob;
  }).finally(() => mediaLoading.delete(url));
  mediaLoading.set(url, task);
  return task;
}

/** 把参考图传到服务器，返回 { name, url, ... }；不再把图片本体塞进请求 JSON。 */
async function uploadReference(file) {
  const form = new FormData();
  form.append("file", file, file.name || "image.png");
  return api("/api/uploads", { method: "POST", body: form });
}

async function urlToFile(url, name) {
  const blob = isUploadUrl(url) ? await fetchMediaBlob(url) : await (await fetch(url)).blob();
  return new File([blob], name, { type: blob.type });
}

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/** 生成唯一 ID。crypto.randomUUID 只在安全上下文（HTTPS、localhost）可用，HTTP 访问时降级。 */
function uid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index++) bytes[index] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 后端真实任务编号是数字；pending-* 是前端占位编号，不能发给 /api/tasks。 */
const isRealTaskId = (id) => id != null && !String(id).startsWith("pending-");

/** 每条会话一条保存队列：同一时刻只有一个保存在飞，避免旧快照盖掉新状态（图“退回去”）。 */
const saveChains = new Map();

/**
 * 会话瘦身：参考图预览只留最近 3 轮，更早的换一行文字占位。
 * 预览图是 base64，一张几十上百 KB，轮次一多整条会话就变成几 MB，每次同步都要整条来回搬。
 */
const KEEP_REFERENCE_TURNS = 3;
const slimConversation = (messages, keepTurns = KEEP_REFERENCE_TURNS) => {
  if (!Array.isArray(messages)) return messages;
  const turnIndexes = [];
  messages.forEach((message, index) => {
    if (message && message.image_turn) turnIndexes.push(index);
  });
  const keep = new Set(turnIndexes.slice(-keepTurns));
  const drop = new Set();
  turnIndexes.forEach((index) => {
    if (!keep.has(index) && index > 0) drop.add(index - 1);
  });
  if (!drop.size) return messages;
  return messages.map((message, index) => {
    if (drop.has(index) && Array.isArray(message.content) && message.content.some((part) => part.type === "image_url")) {
      return { ...message, content: [...message.content.filter((part) => part.type !== "image_url"), { type: "text", text: "〔参考图已省略〕" }] };
    }
    if (!keep.has(index) && message.image_turn && Array.isArray(message.image_turn.references) && message.image_turn.references.length) {
      return { ...message, image_turn: { ...message.image_turn, references: [], references_omitted: true } };
    }
    return message;
  });
};

/** 复制文本。navigator.clipboard 同样只在安全上下文可用，HTTP 访问时退回 execCommand。 */
async function writeClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // 权限被拒或页面不是安全上下文时退回下面的兜底方案
    }
  }
  const area = Object.assign(document.createElement("textarea"), { value: text });
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  const copied = document.execCommand("copy");
  area.remove();
  if (!copied) throw new Error("当前浏览器不支持复制，请手动选择文本复制");
}

/* ---------- 反馈 ---------- */
/** 只在失败、需要等待或需要用户处理时调用，成功状态由界面变化体现。 */
function toast(text, type = "error", icon = "") {
  const store = Alpine.store("toast");
  const item = { id: uid(), text, type, icon };
  store.items.push(item);
  setTimeout(() => store.items.splice(store.items.indexOf(item), 1), type === "error" ? 6000 : 4000);
}

/** 确认弹窗，返回用户是否确认。 */
function confirmDialog({ title, text = "", ok = "确认", danger = true }) {
  return new Promise((resolve) => Object.assign(Alpine.store("confirm"), { open: true, title, text, ok, danger, resolve }));
}

/** 打开全屏图片查看器，images 为 { src, meta } 数组。 */
function lightbox(images, index) {
  Object.assign(Alpine.store("lightbox"), { images, index, zoom: false, open: true });
}

/** 复制文本，并让触发元素短暂高亮作为反馈。 */
async function copyText(text, el) {
  await writeClipboard(text);
  el.animate([{ background: "var(--color-success-soft)" }, { background: "transparent" }], { duration: 800 });
}

let markdownLib;
/** Markdown 渲染：按需加载 marked 与 DOMPurify。 */
async function markdown(text) {
  markdownLib ??= Promise.all([import("/vendor/marked.esm.js"), import("/vendor/dompurify.esm.js")]);
  const [{ marked }, { default: purify }] = await markdownLib;
  return purify.sanitize(marked.parse(text, { breaks: true }));
}

/* ---------- Web Components ---------- */
customElements.define("ui-icon", class extends HTMLElement {
  static observedAttributes = ["name"];
  attributeChangedCallback() {
    this.innerHTML = `<svg aria-hidden="true"><use href="#${this.getAttribute("name")}"></use></svg>`;
  }
});

/** 取当前真实视口尺寸，避免手机布局视口/可视视口不一致导致收边计算错误。 */
function viewportSize() {
  const visual = window.visualViewport;
  return {
    width: Math.max(320, Math.min(window.innerWidth, document.documentElement.clientWidth, visual?.width ?? Infinity)),
    height: Math.max(320, Math.min(window.innerHeight, document.documentElement.clientHeight, visual?.height ?? Infinity)),
  };
}

/** 水平位置：先贴按钮左边；右侧放不下时改贴按钮右边，最后再收进屏幕 8px 安全边距。 */
function fitPanelLeft(rect, panelWidth, viewportWidth) {
  let left = rect.left;
  if (left + panelWidth > viewportWidth - 8) left = rect.right - panelWidth;
  return Math.max(8, Math.min(left, viewportWidth - panelWidth - 8));
}

/** 窄屏弹层居中；宽屏仍按触发按钮左右收边。 */
function fitPanelHorizontal(rect, panelWidth, viewportWidth) {
  if (viewportWidth <= 720) {
    return Math.max(8, Math.min((viewportWidth - panelWidth) / 2, viewportWidth - panelWidth - 8));
  }
  return fitPanelLeft(rect, panelWidth, viewportWidth);
}

/** 计算浮层位置：优先空间更充足的一侧；宽度按面板实际内容测量，不再用固定宽度估算。 */
function panelPlacement(button, panel, { preferredWidth = 320, height = 320 } = {}) {
  const rect = button.getBoundingClientRect();
  const view = viewportSize();
  panel.style.width = "max-content";
  panel.style.maxWidth = `${Math.min(preferredWidth, view.width - 16)}px`;
  const measuredWidth = panel.offsetWidth;
  const panelWidth = Math.max(48, Math.min(measuredWidth || preferredWidth, view.width - 16));
  const aboveSpace = rect.top;
  const belowSpace = view.height - rect.bottom;
  const above = aboveSpace >= belowSpace || rect.bottom + height > view.height;
  const left = fitPanelLeft(rect, panelWidth, view.width);
  const maxHeight = Math.max(80, Math.min(height, (above ? aboveSpace : belowSpace) - 8));
  return { rect, panelWidth, above, left, maxHeight, view };
}

function anchor(button, panel, height = 320) {
  const placement = panelPlacement(button, panel, { preferredWidth: 320, height });
  Object.assign(panel.style, {
    width: `${placement.panelWidth}px`,
    maxWidth: `${Math.min(320, placement.view.width - 16)}px`,
    maxHeight: `${placement.maxHeight}px`,
    left: `${placement.left}px`,
    top: placement.above ? "auto" : `${placement.rect.bottom + 4}px`,
    bottom: placement.above ? `${placement.view.height - placement.rect.top + 4}px` : "auto",
    transform: "",
  });
}

/** 生图数量/比例浮层：使用固定网格宽度，避免首次隐藏时按 max-content 测宽导致右侧出屏。 */
function placeComposerPop(button, panel, retries = 2) {
  if (!button || !panel) return;
  const rect = button.getBoundingClientRect();
  const view = viewportSize();
  const panelWidth = Math.min(300, view.width - 16);
  const aboveSpace = rect.top;
  const belowSpace = view.height - rect.bottom;
  const above = aboveSpace >= belowSpace || rect.bottom + 320 > view.height;
  const left = fitPanelHorizontal(rect, panelWidth, view.width);
  Object.assign(panel.style, {
    position: "fixed",
    width: `${panelWidth}px`,
    maxWidth: "min(300px, calc(100vw - 16px))",
    maxHeight: "min(320px, calc(100dvh - 16px))",
    left: `${left}px`,
    top: above ? "auto" : `${rect.bottom + 4}px`,
    bottom: above ? `${view.height - rect.top + 4}px` : "auto",
    transform: "",
    zIndex: "30",
  });
  if (!panel.offsetWidth && retries > 0) {
    requestAnimationFrame(() => placeComposerPop(button, panel, retries - 1));
  }
}

/** 模型标签：显示 GPT 图标与模型名称，点击复制。 */
customElements.define("ui-model", class extends HTMLElement {
  static observedAttributes = ["name"];
  attributeChangedCallback() {
    const name = this.getAttribute("name");
    this.innerHTML = `<button type="button" class="model-chip" title="点击复制"><ui-icon name="openai" class="icon-sm"></ui-icon><span class="truncate"></span></button>`;
    this.querySelector("span").textContent = name;
    this.firstChild.onclick = () => writeClipboard(name).then(() => toast(`已复制 ${name}`, "success", "openai"), (error) => toast(error.message));
  }
});

/**
 * 下拉选择：替代浏览器原生选择面板。用法 <ui-select x-model="value"><option value="a">A</option></ui-select>，
 * 选项可由 x-for 生成；支持 placeholder、disabled、variant="ghost"、block 类，以及 multiple（值为数组，可多选）。
 */
customElements.define("ui-select", class extends HTMLElement {
  static observedAttributes = ["disabled", "placeholder"];
  #value = "";

  connectedCallback() {
    if (this.button) return;
    this.button = Object.assign(document.createElement("button"), { type: "button" });
    this.label = document.createElement("span");
    this.label.className = "truncate";
    this.button.append(this.label, Object.assign(document.createElement("ui-icon"), { className: "icon-sm text-subtle" }));
    this.button.lastChild.setAttribute("name", "chevron-down");
    this.panel = Object.assign(document.createElement("div"), { className: "dropdown-popover", popover: "auto" });
    this.append(this.button, this.panel);
    this.button.addEventListener("click", () => this.panel.togglePopover() && anchor(this.button, this.panel, 320));
    new MutationObserver((records) => records.some((record) => !this.button.contains(record.target) && !this.panel.contains(record.target)) && this.render()).observe(this, { childList: true, subtree: true, characterData: true, attributeFilter: ["value"] });
    this.render();
  }

  attributeChangedCallback() {
    if (this.button) this.render();
  }

  get value() {
    return this.#value;
  }

  set value(value) {
    this.#value = value;
    if (this.button) this.render();
  }

  get options() {
    return [...this.querySelectorAll(":scope > option")];
  }

  icon() {
    const icon = Object.assign(document.createElement("ui-icon"), { className: "icon-sm" });
    icon.setAttribute("name", this.getAttribute("icon"));
    return icon;
  }

  render() {
    const multiple = this.hasAttribute("multiple");
    const values = Array.isArray(this.#value) ? this.#value : [];
    const selected = (option) => multiple ? values.includes(option.value) : option.value === String(this.#value);
    const current = this.options.find(selected);
    this.label.textContent = multiple ? this.options.filter(selected).map((option) => option.textContent).join(" · ") || this.getAttribute("placeholder") : current ? current.textContent : this.getAttribute("placeholder");
    if (current && this.hasAttribute("icon")) this.label.prepend(this.icon());
    this.label.classList.toggle("text-subtle", !current);
    this.button.disabled = this.hasAttribute("disabled");
    this.panel.replaceChildren(...this.options.map((option) => {
      const item = Object.assign(document.createElement("button"), { type: "button", className: "dropdown-option", textContent: option.textContent });
      if (this.hasAttribute("icon")) item.prepend(this.icon());
      if (multiple) {
        const check = Object.assign(document.createElement("ui-icon"), { className: "icon-sm dropdown-check" });
        check.setAttribute("name", "check");
        item.prepend(check);
      }
      item.setAttribute("aria-selected", selected(option));
      item.addEventListener("click", () => {
        if (multiple) {
          const next = values.includes(option.value) ? values.filter((value) => value !== option.value) : this.options.map((item) => item.value).filter((value) => value === option.value || values.includes(value));
          if (!next.length) return;
          this.#value = next;
        } else {
          this.#value = option.value;
          this.panel.hidePopover();
        }
        this.render();
        const detail = this.#value;
        this.dispatchEvent(new CustomEvent("input", { detail, bubbles: true }));
        this.dispatchEvent(new CustomEvent("change", { detail, bubbles: true }));
      });
      return item;
    }));
  }
});

/**
 * 分页：<ui-pager :page="page" :size="size" :total="total" @change="...">，
 * 居中显示总条数、当前页 / 总页数与每页数量，change 事件 detail 为 { page, size }。
 */
customElements.define("ui-pager", class extends HTMLElement {
  static observedAttributes = ["page", "size", "total", "sizes"];

  attributeChangedCallback() {
    const page = Number(this.getAttribute("page"));
    const size = Number(this.getAttribute("size"));
    const total = Number(this.getAttribute("total"));
    const pages = Math.max(1, Math.ceil(total / size));
    const sizes = (this.getAttribute("sizes") || "10,20,50,100").split(",");
    this.innerHTML = `
      <span>共 ${fmtNumber(total)} 条</span>
      <button type="button" class="btn btn-ghost btn-xs btn-square" data-page="${page - 1}" ${page <= 1 ? "disabled" : ""} aria-label="上一页"><ui-icon name="chevron-left" class="icon-sm"></ui-icon></button>
      <span class="num">${page} / ${pages}</span>
      <button type="button" class="btn btn-ghost btn-xs btn-square" data-page="${page + 1}" ${page >= pages ? "disabled" : ""} aria-label="下一页"><ui-icon name="chevron-right" class="icon-sm"></ui-icon></button>
      <ui-select variant="ghost">${sizes.map((item) => `<option value="${item}">${item} 条/页</option>`).join("")}</ui-select>`;
    const select = this.querySelector("ui-select");
    select.value = String(size);
    select.addEventListener("change", (event) => {
      event.stopPropagation();
      this.emit(1, Number(event.detail));
    });
    this.querySelectorAll("[data-page]").forEach((button) => button.addEventListener("click", () => this.emit(Number(button.dataset.page), size)));
  }

  emit(page, size) {
    this.dispatchEvent(new CustomEvent("change", { detail: { page, size } }));
  }
});

/**
 * 日期选择：原生实现的日历浮层，周一开始。mode="range" 时 x-model 值为 [开始, 结束]，否则为单个日期（YYYY-MM-DD）；未选择时为空。
 */
customElements.define("ui-date", class extends HTMLElement {
  #value = "";

  connectedCallback() {
    if (this.button) return;
    this.range = this.getAttribute("mode") === "range";
    this.button = Object.assign(document.createElement("button"), { type: "button" });
    this.panel = Object.assign(document.createElement("div"), { className: "dropdown-popover date-panel", popover: "auto" });
    this.append(this.button, this.panel);
    this.button.addEventListener("click", (event) => event.target.closest("[data-clear]") ? this.pick(this.range ? [] : "") : this.panel.togglePopover() && anchor(this.button, this.panel, 320));
    this.panel.addEventListener("beforetoggle", (event) => {
      if (event.newState !== "open") return;
      const first = [this.#value].flat()[0];
      this.month = (first ? dayjs(first) : dayjs()).startOf("month");
      this.start = "";
      this.renderPanel();
    });
    this.panel.addEventListener("click", (event) => {
      const step = event.target.closest("[data-step]");
      const day = event.target.closest("[data-day]")?.dataset.day;
      if (step) {
        this.month = this.month.add(Number(step.dataset.step), "month");
        this.renderPanel();
      } else if (day && this.range && !this.start) {
        this.start = this.hover = day;
        this.renderPanel();
      } else if (day) {
        this.pick(this.range ? [this.start, day].sort() : day);
      }
    });
    this.panel.addEventListener("mouseover", (event) => {
      const day = event.target.closest("[data-day]")?.dataset.day;
      if (!this.start || !day || day === this.hover) return;
      this.hover = day;
      this.renderPanel();
    });
    this.render();
  }

  get value() {
    return this.#value;
  }

  set value(value) {
    this.#value = value;
    if (this.button) this.render();
  }

  pick(value) {
    this.#value = value;
    this.render();
    this.panel.hidePopover();
    this.dispatchEvent(new CustomEvent("input", { detail: value, bubbles: true }));
  }

  render() {
    const text = [this.#value].flat().join(" 至 ");
    this.button.innerHTML = `<ui-icon name="calendar-days" class="icon-sm text-subtle"></ui-icon><span class="grow truncate${text ? "" : " text-subtle"}">${text || this.getAttribute("placeholder")}</span>${text ? `<span class="date-clear" data-clear role="button" aria-label="清除日期"><ui-icon name="x" class="icon-sm"></ui-icon></span>` : ""}`;
  }

  renderPanel() {
    const picked = [this.#value].flat();
    const [from, to] = this.start ? [this.start, this.hover].sort() : [picked[0], picked.at(-1)];
    const today = dayjs().format("YYYY-MM-DD");
    const begin = this.month.subtract((this.month.day() + 6) % 7, "day");
    const days = Array.from({ length: 42 }, (_, index) => begin.add(index, "day")).map((day) => {
      const key = day.format("YYYY-MM-DD");
      const classes = [day.month() !== this.month.month() && "outside", key === today && "today", from && key >= from && key <= to && "in-range", (key === from || key === to) && "edge"].filter(Boolean).join(" ");
      return `<button type="button" class="date-day ${classes}" data-day="${key}">${day.date()}</button>`;
    });
    this.panel.innerHTML = `
      <div class="date-head">
        <button type="button" class="btn btn-ghost btn-xs btn-square" data-step="-1" aria-label="上个月"><ui-icon name="chevron-left" class="icon-sm"></ui-icon></button>
        <span class="num">${this.month.format("YYYY 年 M 月")}</span>
        <button type="button" class="btn btn-ghost btn-xs btn-square" data-step="1" aria-label="下个月"><ui-icon name="chevron-right" class="icon-sm"></ui-icon></button>
      </div>
      <div class="date-grid">${["一", "二", "三", "四", "五", "六", "日"].map((name) => `<span class="date-week">${name}</span>`).join("")}${days.join("")}</div>`;
  }
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------- 页面可见性与请求序号 ---------- */
/** 标签页不可见时停掉轮询与自动刷新，回来再补，手机端省电省流量。 */
const pageRuntime = {
  visible: !document.hidden,
  seqs: new Map(),
  next(key) {
    const seq = (this.seqs.get(key) || 0) + 1;
    this.seqs.set(key, seq);
    return seq;
  },
  isLatest(key, seq) {
    return this.seqs.get(key) === seq;
  },
};
document.addEventListener("visibilitychange", () => { pageRuntime.visible = !document.hidden; });

/** 等到页面重新可见；最多等 maxWait，让调用方有机会检查自己是否已经注销。 */
function waitVisible(maxWait = 1000) {
  if (pageRuntime.visible) return Promise.resolve();
  return new Promise((resolve) => {
    let timer = 0;
    const done = () => {
      if (!pageRuntime.visible) return;
      document.removeEventListener("visibilitychange", done);
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      document.removeEventListener("visibilitychange", done);
      resolve();
    }, maxWait);
    document.addEventListener("visibilitychange", done);
  });
}

/* ---------- 页面：login ---------- */
Alpine.data("login", () => ({
  key: "",
  visible: false,
  loading: false,
  error: "",

  async submit() {
    this.loading = true;
    try {
      const data = await api("/auth/login", { method: "POST", body: {}, key: this.key });
      session.set({ key: this.key, role: data.role, name: data.name });
      this.$go("/");
    } catch (error) {
      this.error = error.message;
    } finally {
      this.loading = false;
    }
  },
}));

/* ---------- 页面：overview ---------- */
Alpine.data("overview", () => {
  let chart;
  const timers = {};

  return {
    period: "24h",
    calls: null,
    system: null,
    callsError: "",
    systemError: "",
    loading: false,
    modelPage: 1,
    modelSize: 8,

    init() {
      this.poll("calls", 30000);
      this.poll("system", 5000);
      this.$watch("period", () => {
        chart?.destroy();
        chart = undefined;
        this.calls = null;
        this.modelPage = 1;
        this.load("calls");
      });
    },

    destroy() {
      Object.values(timers).forEach(clearTimeout);
      chart?.destroy();
    },

    poll(kind, interval) {
      const tick = async () => {
        if (pageRuntime.visible) await this.load(kind);
        timers[kind] = setTimeout(tick, interval);
      };
      tick();
    },

    async load(kind) {
      try {
        this[kind] = await api(kind === "calls" ? `/api/overview/calls?period=${this.period}` : "/api/overview/system");
        this[`${kind}Error`] = "";
        if (kind === "calls") this.drawChart();
      } catch (error) {
        this[`${kind}Error`] = error.message;
      }
    },

    async refresh() {
      this.loading = true;
      await Promise.all([this.load("calls"), this.load("system")]);
      this.loading = false;
    },

    rate: (value) => value === null ? "—" : `${value.toFixed(1)}%`,

    get metrics() {
      const { summary } = this.calls;
      return [
        { label: "调用量", icon: "activity", value: fmtNumber(summary.total), meta: `成功 ${fmtNumber(summary.success)} · 失败 ${fmtNumber(summary.failed)}` },
        { label: "成功率", icon: "circle-check", value: this.rate(summary.success_rate), meta: `已完成 ${fmtNumber(summary.success + summary.failed)}` },
        { label: "进行中", icon: "loader-circle", value: fmtNumber(summary.running), meta: "尚未完成的调用" },
        { label: "平均耗时", icon: "clock-3", value: summary.average_duration_ms === null ? "—" : `${(summary.average_duration_ms / 1000).toFixed(1)} s`, meta: "已完成调用" },
      ];
    },

    get pagedModels() {
      return this.calls.models.slice((this.modelPage - 1) * this.modelSize, this.modelPage * this.modelSize);
    },

    get resources() {
      const { memory, disk } = this.system ?? {};
      return [
        { label: "本进程内存", icon: "memory-stick", tip: memory ? `本服务进程占用内存占系统总内存的比例；系统可用 ${fmtBytes(memory.available)}` : "本服务进程占用内存占系统总内存的比例", percent: memory?.process_percent, meta: memory ? `${fmtBytes(memory.process)} · 系统整体 ${memory.percent.toFixed(1)}%（${fmtBytes(memory.used)} / ${fmtBytes(memory.total)}）` : "—" },
        { label: "磁盘", icon: "hard-drive", tip: disk ? `运行目录所在磁盘：${disk.path}` : "运行目录所在磁盘", percent: disk?.percent, meta: disk ? `${fmtBytes(disk.used)} / ${fmtBytes(disk.total)} · 剩余 ${fmtBytes(disk.free)}` : "—" },
      ];
    },

    async drawChart() {
      const { default: Chart } = await import("https://cdn.jsdelivr.net/npm/chart.js@4.6.1/auto/+esm");
      await this.$nextTick();
      const style = getComputedStyle(document.documentElement);
      const token = (name) => style.getPropertyValue(name).trim();
      const labels = this.calls.trend.map((item) => dayjs(item.time).format(this.period === "24h" ? "HH:mm" : "MM-DD HH:mm"));
      const datasets = [["success", "成功", "--chart-1"], ["failed", "失败", "--chart-2"], ["running", "进行中", "--chart-3"]].map(([key, label, color]) => ({
        label,
        data: this.calls.trend.map((item) => item[key]),
        backgroundColor: token(color),
        borderRadius: 4,
        maxBarThickness: 20,
        stack: "calls",
      }));
      if (chart) {
        Object.assign(chart.data, { labels, datasets });
        chart.update("none");
        return;
      }
      Chart.defaults.font.family = token("--font-sans");
      Chart.defaults.font.size = 12;
      Chart.defaults.color = token("--color-text-muted");
      chart = new Chart(this.$refs.trend, {
        type: "bar",
        data: { labels, datasets },
        options: {
          maintainAspectRatio: false,
          animation: false,
          interaction: { mode: "index", intersect: false },
          plugins: { legend: { position: "bottom", labels: { boxWidth: 8, boxHeight: 8, usePointStyle: true, pointStyle: "rectRounded" } } },
          scales: {
            x: { stacked: true, grid: { display: false }, border: { display: false }, ticks: { maxTicksLimit: 8, maxRotation: 0 } },
            y: { stacked: true, beginAtZero: true, border: { display: false }, grid: { color: token("--chart-grid") }, ticks: { precision: 0 } },
          },
        },
      });
    },
  };
});

/* ---------- 页面：chat ---------- */
/** 生图真实步骤：与后端 ai.go 里 stage() 上报的文案一一对应，卡片按当前文案点亮到第几步。 */
const imageStages = [
  { label: "确认账号额度", match: ["正在确认账号额度", "已选择账号", "等待账号"] },
  { label: "提交请求", match: ["正在向上游提交生图请求", "正在提交提示词", "正在上传参考图", "正在请求 Codex", "正在准备请求"] },
  { label: "等待上游出图", match: ["上游已返回", "正在检查图片", "等待上游出图"] },
  { label: "下载图片", match: ["正在下载图片"] },
  { label: "保存图片", match: ["正在保存图片", "正在上传图床"] },
];
/**
 * 卡片上直接显示后端上报的原始阶段文案，一个字都不改——这样和日志页逐字一致。
 * 步骤点只负责点亮到第几步，文案本身不做二次包装。
 */
const taskStage = (part) => {
  if (part.status === "success") return { step: 5, label: "已完成" };
  const progress = (part.progress || "").trim();
  if (part.status === "queued") return { step: 1, label: progress || "已提交 · 正在交给后端" };
  const index = imageStages.findIndex((stage) => stage.match.some((word) => progress.includes(word)));
  if (index < 0) return { step: 1, label: progress || "正在生成" };
  return { step: index + 1, label: progress };
};
const ratios = [["1:1", 1024, 1024, "square"], ["2:3", 1024, 1536, "rectangle-vertical"], ["3:2", 1536, 1024, "rectangle-horizontal"], ["3:4", 1024, 1365, "rectangle-vertical"], ["4:3", 1365, 1024, "rectangle-horizontal"], ["9:16", 1088, 1920, "rectangle-vertical"], ["16:9", 1920, 1088, "rectangle-horizontal"], ["auto", 1024, 1024, "image"]];
const running = (part) => part.status === "queued" || part.status === "running";
const imagePart = (task, index, total, ratio) => ({ type: "image_task", task_id: String(task.id), index, total, ratio, status: task.status, progress: task.progress, elapsed_seconds: task.elapsed_seconds, duration_ms: task.duration_ms, created_at: task.created_at, started_at: task.started_at, width: task.results[0]?.width, height: task.results[0]?.height, url: task.results[0]?.url, error: task.error, confirmed: task.status === "error" });
// 缩略图带尺寸版本号：响应是 immutable 缓存，不加版本改了尺寸老浏览器也看不到新图。
const thumbUrl = (url) => url && url.includes("/images/") ? url.replace("/images/", "/image-thumbnails/").replace(/\?v=\d+$/, "") + "?v=480" : url;
const sameImagePart = (a, b) => Boolean(a && b) && a.task_id === b.task_id && a.status === b.status && a.url === b.url && a.progress === b.progress && a.error === b.error && a.width === b.width && a.height === b.height;
// 写进会话记录的一律用缩略版，避免几 MB 的 base64 反复回写；发给接口的仍用原图。
// 会话记录里只落服务器的短地址：以前这里塞的是压过的 base64，一条记录能到几百 KB，列表和打开会话都跟着慢。
const userContent = (text, images) => {
  const ready = (images || []).filter((image) => image && image.url);
  return ready.length ? [...(text ? [{ type: "text", text }] : []), ...ready.map((image) => ({ type: "image_url", image_url: { url: image.url } }))] : text;
};
const sizeOf = (settings) => settings.ratio === "auto" ? "auto" : ratios.find(([value]) => value === settings.ratio).slice(1, 3).join("x");
const fromUrl = async (url, name) => ({ id: uid(), name, url, file: await urlToFile(url, name) });

/** 创作模式：每个模式对应的记录类型，第一个为默认类型。 */
const creationModes = [
  { value: "chat", label: "聊天", icon: "message-circle", types: ["chat"] },
  { value: "image", label: "生图", icon: "image", types: ["image"] },
  { value: "voice", label: "语音", icon: "audio-lines", types: ["speech", "transcription"] },
];
const recordIcons = { chat: "message-circle", image: "image", speech: "audio-lines", transcription: "mic" };

Alpine.data("chat", () => {
  const retrying = new Set();
  let recorder, elapsedTimer;

  return {
    modes: creationModes,
    recordIcons,
    efforts: [["", "默认思考"], ["low", "低思考"], ["medium", "中思考"], ["high", "高思考"], ["xhigh", "超高思考"]],
    voices: [
      ["juniper", "Juniper · 开朗轻快"],
      ["maple", "Maple · 欢快直率"],
      ["cove", "Cove · 沉稳直接"],
      ["breeze", "Breeze · 生动真诚"],
      ["orbit", "Spruce · 平静笃定"],
      ["glimmer", "Sol · 机敏松弛"],
      ["ember", "Ember · 自信乐观"],
      ["fathom", "Arbor · 随和百搭"],
      ["vale", "Vale · 明亮好奇"],
    ],
    formats: [["mp3", "MP3"], ["opus", "Opus"], ["aac", "AAC"], ["flac", "FLAC"], ["wav", "WAV"]],
    ratios,
    taskStage,
    mode: "image",
    type: "image",
    list: [],
    loaded: {},
    activeId: null,
    models: ["auto"],
    model: "auto",
    imageModels: [],
    effort: "",
    webSearch: false,
    voice: "cove",
    format: "mp3",
    audio: null,
    recording: false,
    quota: null,
    settings: { ratio: "9:16", count: 3 },
    promptOpen: {},
    input: "",
    images: [],
    media: {},
    loading: false,
    submitting: 0,
    imageActive: 0,
    removing: false,
    error: "",
    sideOpen: false,
    gone: false,
    polling: new Set(),
    showScroll: false,
    streamEl: null,
    now: Date.now(),
    markupOpen: false,
    markupSrc: "",
    markupId: null,
    markupTool: "pen",
    markupColor: "#ff2d55",
    markupWidth: 6,
    markupStrokes: [],
    markupStageWidth: 0,
    markupStageHeight: 0,
    markupDrawing: false,
    markupEmpty: true,

    init() {
      elapsedTimer = setInterval(() => { this.now = Date.now(); }, 1000);
      this.restoreDraft();
      // 侧栏先用本地缓存的记录列表，网络回来再覆盖，避免打开就空着
      cacheStore.get("list", "meta").then((cached) => {
        if (Array.isArray(cached) && cached.length && !this.list.length) this.list = cached;
      });
      api("/v1/models").then((result) => {
        const ids = [...new Set(result.data.map((item) => item.id))];
        this.models = [...new Set(["auto", ...result.data.filter((item) => item.type !== "image").map((item) => item.id)])];
        this.imageModels = result.data.filter((item) => item.type === "image").map((item) => item.id);
        if (this.type === "image") this.model = this.imageModels[0] || "auto";
      }).catch((error) => this.error = error.message);
      api("/api/conversations").then(async (result) => {
        this.list = result;
        // 别的设备删掉的记录，本地缓存也一起删，免得下次又从本地“冒”出来
        const ids = new Set(result.map((item) => String(item.id)));
        const cachedList = await cacheStore.get("list", "meta");
        (Array.isArray(cachedList) ? cachedList : []).forEach(({ id }) => {
          if (!ids.has(String(id))) cacheStore.del(String(id));
        });
        cacheStore.put("list", result.map(({ id, title, type }) => ({ id, title, type })), "meta");
      }).catch((error) => this.error = error.message);
      // 回到创作台时接着打开上次的会话，正在生成的任务由 select 里的 poll 续上。
      const lastChat = localStorage.getItem(LAST_CHAT_KEY);
      if (lastChat) this.select(Number(lastChat) || lastChat);
      this.loadQuota();
    },

    destroy() {
      this.gone = true;
      clearInterval(elapsedTimer);
      recorder?.stream.getTracks().forEach((track) => track.stop());
    },

    async loadQuota() {
      if (session.get().role !== "admin") return;
      try {
        this.quota = (await api("/api/accounts/summary")).quota;
      } catch (error) {
        toast(error.message);
      }
    },

    /** 草稿持久化：提示词和参考图在刷新、切换会话后仍保留。 */
    /** 等图片真正可显示，用于全屏查看这类必须先有地址的场景。 */
    async imageReady(url) {
      if (!url) return "";
      if (!isUploadUrl(url)) return url;
      if (this.media[url]) return this.media[url];
      try {
        const blob = await fetchMediaBlob(url);
        this.media[url] = URL.createObjectURL(blob);
      } catch { /* 取不到就留空，查看器会显示占位 */ }
      return this.media[url] || "";
    },

    async openPhotos(list, index) {
      const images = await Promise.all(list.map(async (item) => ({ src: await this.imageReady(item), meta: "" })));
      lightbox(images, index);
    },

    saveDraft() {
      try {
        // 草稿只存缩略版：localStorage 只有 5MB，原图 base64 会直接超限，导致整份草稿静默丢失。
      draft.set({ input: this.input, images: this.images.filter((image) => image.url).map(({ id, name, url }) => ({ id, name, url })) });
      } catch { /* 本地存储不足时仅保留在当前页面 */ }
    },

    restoreDraft() {
      const saved = draft.get();
      if (!saved) return;
      this.input = saved.input || "";
      this.images = (saved.images || []).map((item) => ({ ...item, file: null }));
    },

    /** 草稿里的参考图还原成 File：优先用内存中的 File，否则由 data URL 转 Blob。 */
    async draftFile(image) {
      if (image.file) return image.file;
      const blob = await (await fetch(image.url)).blob();
      return new File([blob], image.name || "reference.png", { type: blob.type || "image/png" });
    },

    get active() {
      return this.loaded[this.activeId];
    },

    get messages() {
      return this.active ? this.active.messages : [];
    },

    get waiting() {
      return this.loading && this.messages.at(-1)?.role === "user";
    },

    get canSend() {
      // 生图允许连续提交；聊天/语音仍等待当前请求结束，避免流消息互相覆盖。
      if (this.mode !== "image" && this.loading) return false;
      if (this.mode === "chat") return this.input || this.images.length;
      if (this.type === "transcription") return Boolean(this.audio);
      return this.input;
    },

    get placeholder() {
      return { chat: this.webSearch ? "搜索网络并提问" : "输入问题", image: this.images.length ? "描述怎么改；先在图上标注会更准" : "描述想要生成的画面", speech: "输入要合成的文本" }[this.type];
    },

    get settingsLabel() {
      return `${this.settings.ratio} · ${this.settings.count} 张`;
    },

    setMode(mode) {
      this.mode = mode;
      this.setType(creationModes.find((item) => item.value === mode).types[0]);
    },

    setType(type) {
      this.type = type;
      this.model = type === "image" ? this.imageModels[0] : "auto";
      this.webSearch = false;
      this.error = "";
      if (this.mode === "voice") this.images = [];
    },

    async select(id) {
      // 快速连点会话时，只有最后一次请求的响应能落到页面上，先回来的旧数据直接丢弃。
      const seq = pageRuntime.next("chat:select");
      this.activeId = id;
      this.error = "";
      this.sideOpen = false;
      try {
        // 本地有缓存就先渲染，网络回来再对齐：打开旧会话不用等服务器
        const cached = await cacheStore.get(String(id));
        if (cached && pageRuntime.isLatest("chat:select", seq)) {
          this.loaded[id] = cached;
          localStorage.setItem(LAST_CHAT_KEY, String(id));
          this.pinBottom();
          this.hydrateImages(cached.messages);
        }
        const record = await api(`/api/conversations/${id}`);
        if (!pageRuntime.isLatest("chat:select", seq)) return;
        localStorage.setItem(LAST_CHAT_KEY, String(id));
        // 平台那份比本地还旧（本地刚生成完、保存还没落库）就保住本地并推上去，别把新内容冲掉；
        // 其余情况以平台为准，这样手机和电脑之间才是同步的。
        const localCount = this.loaded[id]?.messages?.length || 0;
        const serverCount = record.messages?.length || 0;
        const keepLocal = localCount > serverCount;
        if (!keepLocal) {
          this.loaded[id] = record;
          this.hydrateImages(record.messages);
          this.cacheRecord(id);
        } else {
          this.hydrateImages(this.loaded[id].messages);
          this.saveLater(id);
        }
        await this.claimOrphans(id);
        if (!pageRuntime.isLatest("chat:select", seq)) return;
        this.markPendingFailed(this.loaded[id]);
        // 老记录可能还背着几 MB 的参考图预览：第一次打开时顺手瘦身写回，之后每次打开都快。
        const current = this.loaded[id];
        if (current.type === "image" && JSON.stringify(current.messages || []).length > 600000) this.saveLater(id);
        const recordMode = creationModes.find((item) => item.types.includes(current.type))?.value;
        if (recordMode) this.setMode(recordMode);
        this.poll(id);
      } catch (error) {
        if (!pageRuntime.isLatest("chat:select", seq)) return;
        this.activeId = null;
        // 记录已被删除或读取失败时别记住它，否则每次进创作台都会白报一次错
        if (localStorage.getItem(LAST_CHAT_KEY) === String(id)) localStorage.removeItem(LAST_CHAT_KEY);
        this.error = error.message;
      }
    },

    /**
     * 认领：提交请求的响应丢了（超时、断网、中途刷新），但后端其实已经建好了任务。
     * 用后端任务表按「提示词 + 提交时间」把这一轮找回来，避免“日志里有图、框里报错”。
     * 只认领带提交时间戳的新轮次；老记录没有时间戳就不认，宁可不认也不认错。
     */
    async claimOrphans(id) {
      const record = this.loaded[id];
      if (!record) return;
      const orphans = [];
      (record.messages || []).forEach((message, index) => {
        const turn = message && message.image_turn;
        if (!turn || !turn.at) return;
        const parts = this.parts(message, "image_task");
        if (!parts.length || parts.every((part) => isRealTaskId(part.task_id))) return;
        orphans.push({ index, message, turn, parts });
      });
      if (!orphans.length) return;
      let items = [];
      try {
        items = (await api("/api/tasks?type=image_generation")).items || [];
      } catch {
        return;
      }
      const used = new Set();
      (record.messages || []).forEach((message) => this.parts(message, "image_task").forEach((part) => {
        if (isRealTaskId(part.task_id)) used.add(String(part.task_id));
      }));
      let adopted = false;
      for (const orphan of orphans) {
        const at = Number(orphan.turn.at);
        if (!Number.isFinite(at)) continue;
        // 时间窗：提交前 2 分钟到提交后 30 分钟，避免把别的轮次的任务认成自己的。
        const candidates = items.filter((task) => {
          if (!task || used.has(String(task.id))) return false;
          if (task.prompt !== orphan.turn.prompt) return false;
          const created = Date.parse(task.created_at);
          return Number.isFinite(created) && created >= at - 120000 && created <= at + 30 * 60000;
        }).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
        if (!candidates.length) continue;
        let next = 0;
        const content = orphan.message.content.map((part) => {
          if (part.type !== "image_task" || isRealTaskId(part.task_id)) return part;
          const task = candidates[next];
          if (!task) return part;
          next += 1;
          used.add(String(task.id));
          adopted = true;
          return imagePart(task, part.index, part.total, part.ratio);
        });
        record.messages[orphan.index] = { ...orphan.message, content };
      }
      if (adopted) this.saveLater(id);
    },

    /** 刷新/重新打开记录时，尚未拿到后端编号的占位卡片不能一直等待，标记为提交中断。 */
    markPendingFailed(record) {
      record.messages = (record.messages || []).map((message) => {
        if (!Array.isArray(message.content)) return message;
        return { ...message, content: message.content.map((part) => part.type === "image_task" && !isRealTaskId(part.task_id) ? { ...part, status: "error", error: "提交中断，请重新生成" } : part) };
      });
    },

    newRecord() {
      this.activeId = null;
      localStorage.removeItem(LAST_CHAT_KEY);
      this.error = "";
      this.sideOpen = false;
    },

    async remove(item) {
      if (!await confirmDialog({ title: "删除记录", text: `确定删除「${item.title}」吗？生成中的任务会在后端继续跑完，但不再显示在本面板。`, ok: "删除" })) return;
      this.removing = true;
      try {
        await api(`/api/conversations/${item.id}`, { method: "DELETE" });
        this.list = this.list.filter((entry) => entry.id !== item.id);
        cacheStore.del(String(item.id));
        if (this.activeId === item.id) {
          this.activeId = null;
          localStorage.removeItem(LAST_CHAT_KEY);
        }
      } catch (error) {
        toast(error.message);
      } finally {
        this.removing = false;
      }
    },

    /** 删除一轮：用户提示词连同最近一条 assistant 结果一起移除。 */
    async removeTurn(index) {
      const record = this.active;
      if (!record || !Array.isArray(record.messages)) return;
      const messages = [...record.messages];
      const message = messages[index];
      if (!message) return;
      let start = index;
      let end = index;
      if (message.role === "user") {
        start = index;
        if (messages[index + 1]?.role === "assistant") end = index + 1;
      } else {
        if (index > 0 && messages[index - 1]?.role === "user") start = index - 1;
        end = index;
      }
      if (!await confirmDialog({ title: "删除这一轮", text: "确定删除这一轮提示词和结果吗？", ok: "删除" })) return;
      const next = messages.filter((_, i) => i < start || i > end);
      record.messages = next;
      await this.save(record.id, { messages: next });
      this.list = this.list.map((entry) => entry.id === record.id ? { ...entry, messages: next } : entry);
    },

    async clearAll() {
      if (!await confirmDialog({ title: "清空记录", text: "删除全部创作记录，此操作无法撤销。", ok: "全部删除" })) return;
      try {
        await api("/api/conversations", { method: "DELETE" });
        this.list = [];
        await cacheStore.clear();
        localImages.forEach((src) => URL.revokeObjectURL(src));
        localImages.clear();
        this.imageTick++;
        this.activeId = null;
        this.sideOpen = false;
      } catch (error) {
        toast(error.message);
      }
    },

    /** 更新本地记录并同步保存（等写库完成）。 */
    async save(id, changes) {
      Object.assign(this.loaded[id], changes);
      await this.enqueueSave(id);
    },

    /** 只排队、不等待的保存：界面立刻继续，写库在后台按顺序进行。 */
    saveLater(id) {
      this.enqueueSave(id).catch(() => {});
    },

    /**
     * 保存排队：同一条会话永远只有一个保存在飞。
     * 队列只发“当前内存里的最新一份”，所以即使短时间连着改好几次，也不会出现旧内容盖掉新内容。
     */
    enqueueSave(id) {
      const prev = saveChains.get(id) || Promise.resolve();
      const run = prev.then(() => this.flushConversation(id), () => this.flushConversation(id));
      saveChains.set(id, run.catch(() => {}));
      return run;
    },

    flushConversation(id) {
      const record = this.loaded[id];
      if (!record) return Promise.resolve();
      // 生图记录每次写库前瘦身：老轮次的参考图 base64 不再反复搬运。
      if (record.type === "image") record.messages = slimConversation(record.messages);
      const body = { messages: record.messages };
      if (record.extra !== undefined) body.extra = record.extra;
      return api(`/api/conversations/${id}`, { method: "PATCH", body }).then((data) => {
        this.cacheRecord(id);
        return data;
      });
    },

    /** 有当前记录就一直追加一轮，只有用户点「新建」后（无当前记录）的第一次提交才创建记录；turn 只含本轮用户消息，不带上下文。 */
    async begin(type, model, title, content, extra, tail) {
      const turn = [{ role: "user", content }];
      const appended = tail ? [...turn, tail] : turn;
      if (this.active) {
        const messages = [...this.active.messages, ...appended];
        // 先在本地追加用户消息，页面立即显示提示词，再后台同步到服务端。
        this.loaded[this.activeId].messages = messages;
        await this.save(this.activeId, { messages });
        return { id: this.activeId, messages, turn };
      }
      // 新建记录时把占位卡片一起发过去，省掉紧接着的一次整条保存。
      const created = await api("/api/conversations", { method: "POST", body: { title: title.slice(0, 30), type, model, messages: appended, extra } });
      this.loaded[created.id] = created;
      this.list.unshift({ id: created.id, title: created.title, type });
      this.activeId = created.id;
      return { id: created.id, messages: appended, turn };
    },

    async addImages(files) {
      this.error = "";
      for (const file of [...files]) {
        if (!file.type.startsWith("image/")) { this.error = `${file.name} 不是图片文件`; continue; }
        if (file.size > 10 * 1024 * 1024) { this.error = `${file.name} 超过 10MB`; continue; }
        const id = uid();
        // 先落地本地缩略图，缩略图立刻出现在输入框上方；上传在后台跑，点提交时会等它完成。
        const preview = await downscale(await readDataUrl(file));
        const image = { id, name: file.name, url: "", preview, file, uploading: true, task: null };
        this.images.push(image);
        const target = this.images[this.images.length - 1];
        target.task = uploadReference(file).then((uploaded) => {
          const current = this.images.find((item) => item.id === id);
          if (current) { current.url = uploaded.url; current.uploading = false; }
          this.saveDraft();
          return uploaded.url;
        }).catch((error) => {
          this.images = this.images.filter((item) => item.id !== id);
          this.error = `${file.name} 上传失败：${error.message}`;
          this.saveDraft();
          throw error;
        });
      }
      this.saveDraft();
    },

    /** 提交前等参考图传完：上传是后台跑的，用户可能刚选完就点了发送。 */
    async readyImages(list) {
      const items = Array.isArray(list) ? list : [];
      const pending = items.filter((image) => image && image.task && !image.url);
      if (pending.length) {
        await Promise.all(pending.map((image) => image.task.catch(() => {})));
      }
      if (items.some((image) => image && !image.url)) {
        throw new Error("参考图还没上传完成，稍等一下再点发送");
      }
      return items;
    },

    /* ---------- 图上标注：把圈画烧进参考图，再随参考图一起提交 ---------- */
    async openMarkup(id) {
      const image = this.images.find((item) => item.id === id);
      if (!image) return;
      this.markupId = id;
      // 草稿恢复的参考图可能只剩服务器短地址，先换成可直接画的本地地址
      this.markupSrc = await this.imageReady(image.preview || image.url);
      this.markupStrokes = [];
      this.markupEmpty = true;
      this.markupTool = "pen";
      this.markupColor = "#ff2d55";
      this.markupWidth = 6;
      this.markupOpen = true;
      this.$nextTick(() => this.loadMarkup());
    },

    loadMarkup() {
      const canvas = this.$refs.markupCanvas;
      if (!canvas) return;
      const image = new Image();
      image.onload = () => {
        // 上限 1600：手机内存吃得消，也够模型看清标注位置。
        const scale = Math.min(1, 1600 / Math.max(image.naturalWidth, image.naturalHeight));
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        // 舞台按可用空间等比缩放，画面和画布同尺寸，避免出现黑边导致标注错位。
        const panel = canvas.closest(".markup-panel");
        const availWidth = Math.max(240, Math.min(688, (panel?.clientWidth || window.innerWidth) - 32));
        const availHeight = Math.max(200, Math.min(window.innerHeight * 0.6, 640));
        const fit = Math.min(availWidth / canvas.width, availHeight / canvas.height);
        this.markupStageWidth = Math.round(canvas.width * fit);
        this.markupStageHeight = Math.round(canvas.height * fit);
        this.redrawMarkup();
      };
      image.onerror = () => { this.error = "参考图读取失败，无法标注"; };
      image.src = this.markupSrc;
    },

    markupPoint(event) {
      const canvas = this.$refs.markupCanvas;
      const rect = canvas.getBoundingClientRect();
      return [(event.clientX - rect.left) * canvas.width / rect.width, (event.clientY - rect.top) * canvas.height / rect.height];
    },

    markupDown(event) {
      if (!this.markupOpen || event.button > 0) return;
      event.preventDefault();
      this.$refs.markupCanvas.setPointerCapture?.(event.pointerId);
      const [x, y] = this.markupPoint(event);
      this.markupStrokes.push({ tool: this.markupTool, color: this.markupColor, width: this.markupWidth, points: [[x, y]] });
      this.markupDrawing = true;
      this.redrawMarkup();
    },

    markupMove(event) {
      if (!this.markupDrawing) return;
      event.preventDefault();
      const [x, y] = this.markupPoint(event);
      this.markupStrokes[this.markupStrokes.length - 1].points.push([x, y]);
      this.redrawMarkup();
    },

    markupUp(event) {
      if (!this.markupDrawing) return;
      try { this.$refs.markupCanvas.releasePointerCapture?.(event.pointerId); } catch {}
      this.markupDrawing = false;
    },

    redrawMarkup() {
      const canvas = this.$refs.markupCanvas;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      // 线宽按画布分辨率换算：面板上选 6px，导出到 1600 宽的图上也不会变细成一条线。
      const scale = Math.max(1, canvas.width / 800);
      for (const stroke of this.markupStrokes) {
        ctx.save();
        ctx.globalCompositeOperation = stroke.tool === "erase" ? "destination-out" : "source-over";
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        ctx.strokeStyle = stroke.color;
        ctx.fillStyle = stroke.color;
        ctx.lineWidth = stroke.width * scale;
        const points = stroke.points;
        if (points.length === 1) {
          ctx.beginPath();
          ctx.arc(points[0][0], points[0][1], ctx.lineWidth / 2, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.moveTo(points[0][0], points[0][1]);
          for (let index = 1; index < points.length; index++) ctx.lineTo(points[index][0], points[index][1]);
          ctx.stroke();
        }
        ctx.restore();
      }
      this.markupEmpty = !this.markupStrokes.length;
    },

    undoMarkup() {
      this.markupStrokes.pop();
      this.redrawMarkup();
    },

    clearMarkup() {
      this.markupStrokes = [];
      this.redrawMarkup();
    },

    closeMarkup() {
      this.markupOpen = false;
      this.markupDrawing = false;
      this.markupStrokes = [];
    },

    async saveMarkup() {
      const image = this.images.find((item) => item.id === this.markupId);
      const canvas = this.$refs.markupCanvas;
      if (!image || !canvas) return;
      try {
        if (this.markupEmpty) { this.closeMarkup(); return; }
        const merged = document.createElement("canvas");
        merged.width = canvas.width;
        merged.height = canvas.height;
        const ctx = merged.getContext("2d");
        const base = new Image();
        base.src = this.markupSrc;
        await new Promise((resolve, reject) => { base.onload = resolve; base.onerror = reject; });
        ctx.drawImage(base, 0, 0, merged.width, merged.height);
        ctx.drawImage(canvas, 0, 0);
        const url = merged.toDataURL("image/jpeg", 0.9);
        // 标注后的图同样走上传，会话里只留短地址
        image.preview = await downscale(url, 768);
        const blob = await (await fetch(url)).blob();
        const uploaded = await uploadReference(new File([blob], image.name || "image.png", { type: blob.type }));
        image.url = uploaded.url;
        image.file = null;
        image.marked = true;
        this.saveDraft();
        this.closeMarkup();
      } catch (error) {
        this.error = "标注保存失败：" + error.message;
      }
    },

    paste(event) {
      if (this.mode === "voice" || !event.clipboardData.files.length) return;
      event.preventDefault();
      this.addImages(event.clipboardData.files);
    },

    send() {
      if (!this.canSend) return;
      if (this.mode === "image") return this.runImageTurn(this.input, this.model, this.settings, this.images);
      if (this.type === "speech") return this.sendSpeech();
      if (this.type === "transcription") return this.sendTranscription();
      return this.sendChat();
    },

    async sendChat() {
      const extra = { web_search: this.webSearch, reasoning_effort: this.effort };
      const body = { model: this.model, stream: true, ...(this.effort && { reasoning: { effort: this.effort } }), ...(this.webSearch && { tools: [{ type: "web_search" }] }) };
      this.loading = true;
      this.error = "";
      let id, base, turn, output = "";
      try {
        const refs = await this.readyImages(this.images);
        ({ id, messages: base, turn } = await this.begin("chat", this.model, this.input || "图片提问", userContent(this.input, refs), extra));
        this.input = "";
        this.images = [];
        this.saveDraft();
        this.scrollToBottom();
        await api.stream("/v1/responses", { ...body, input: turn }, (event) => {
          if (event.type !== "response.output_text.delta") return;
          output += event.delta;
          this.loaded[id].messages = [...base, { role: "assistant", content: output }];
        });
        await this.save(id, { messages: [...base, { role: "assistant", content: output }] });
      } catch (error) {
        this.error = error.message;
        if (id && !output) await this.save(id, { messages: [...base, { role: "assistant", content: error.message }] });
      } finally {
        this.loading = false;
      }
    },

    async sendSpeech() {
      const { input, voice, format } = this;
      this.loading = true;
      this.error = "";
      let id, base;
      try {
        ({ id, messages: base } = await this.begin("speech", voice, input, input, { voice, format }));
        this.input = "";
        this.saveDraft();
        this.scrollToBottom();
        const blob = await api.blob("/v1/audio/speech", { method: "POST", body: { input, voice, response_format: format } });
        await this.save(id, { messages: [...base, { role: "assistant", content: [{ type: "audio", url: await readDataUrl(blob), format }] }] });
      } catch (error) {
        this.error = error.message;
        if (id) await this.save(id, { messages: [...base, { role: "assistant", content: `合成失败：${error.message}` }] });
      } finally {
        this.loading = false;
      }
    },

    async sendTranscription() {
      const file = this.audio;
      const form = new FormData();
      form.append("file", file);
      form.append("model", "gpt-transcribe");
      this.loading = true;
      this.error = "";
      let id, base;
      try {
        ({ id, messages: base } = await this.begin("transcription", "gpt-transcribe", file.name, [{ type: "audio_file", name: file.name, size: file.size }], {}));
        this.audio = null;
        const { text } = await api("/v1/audio/transcriptions", { method: "POST", body: form });
        await this.save(id, { messages: [...base, { role: "assistant", content: text }] });
      } catch (error) {
        this.error = error.message;
        if (id) await this.save(id, { messages: [...base, { role: "assistant", content: `转写失败：${error.message}` }] });
      } finally {
        this.loading = false;
      }
    },

    pickAudio(event) {
      this.audio = event.target.files[0];
      this.error = "";
      event.target.value = "";
    },

    async startRecording() {
      this.error = "";
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const chunks = [];
        recorder = new MediaRecorder(stream);
        recorder.ondataavailable = (event) => chunks.push(event.data);
        recorder.onstop = () => {
          stream.getTracks().forEach((track) => track.stop());
          const blob = new Blob(chunks, { type: recorder.mimeType });
          this.audio = new File([blob], `录音-${dayjs().format("MMDD-HHmmss")}.webm`, { type: blob.type });
          this.recording = false;
        };
        recorder.start();
        this.recording = true;
      } catch (error) {
        this.error = error.message;
      }
    },

    stopRecording() {
      recorder.stop();
    },

    async submitImage(prompt, model, settings, refs, historyId, turnId) {
      // 参考图现在是 server 端地址：带上参考图就必须走 image-edit（生成接口不再收图）。
      const images = refs.map(({ url }) => url).filter(Boolean);
      const body = { prompt, model, size: sizeOf(settings), n: 1 };
      if (images.length) body.images = images;
      if (historyId) body.history_id = historyId;
      if (turnId) body.turn_id = turnId;
      return api(images.length ? "/api/tasks/image-edit" : "/api/tasks/image-generation", { method: "POST", body });
    },

    async runImageTurn(prompt, model, settings, refs) {
      // 参考图是后台在上传的：先等它们拿到服务器地址，否则这一轮会漏掉参考图。
      refs = await this.readyImages(refs).catch((error) => { this.error = error.message; return null; });
      if (!refs) return;
      // at 记录点击提交的时刻：提交响应丢了也能按“提示词 + 时间”把后端任务认领回来。
      const turn = { token: uid(), prompt, model, settings: { ...settings }, references: refs.map(({ id, name, url }) => ({ id, name, url })), at: Date.now() };
      const extra = { image_settings: turn.settings };
      this.imageActive++;
      this.submitting++;
      this.loading = true;
      this.error = "";
      let id, base, userMsg;
      let placeholderParts = [];
      const assistant = (content) => ({ role: "assistant", content, image_turn: turn });
      try {
        placeholderParts = Array.from({ length: settings.count }, (_, i) => ({
          type: "image_task", task_id: `pending-${uid()}`, index: i + 1, total: settings.count, ratio: settings.ratio, status: "queued", progress: "", error: "", url: null,
        }));
        const referenceContent = userContent(prompt, refs);
        if (this.active) {
          // 已有记录：本地立刻贴上提示词和占位框，保存丢到后台排队，不再等它写完才去提交。
          id = this.activeId;
          base = [...this.active.messages];
          userMsg = { role: "user", content: referenceContent };
          this.loaded[id].messages = [...base, userMsg, assistant(placeholderParts)];
          this.loaded[id].extra = extra;
          // 平滑滚到新卡底部：能看见滚动过程，卡片一出生就完整可见
          this.smoothPin();
          this.cacheRecord(id);
          this.saveLater(id);
        } else {
          ({ id, messages: base } = await this.begin("image", model, prompt, referenceContent, extra, assistant(placeholderParts)));
          this.smoothPin();
        }
        // 占位卡片已经显示出来，提交动作转到后台：按钮立刻停止转圈，
        // 用户可以马上再点一次发送，不用等整条提交链路跑完。
        this.submitting--;
        this.loading = this.submitting > 0;
        void this.createImageTasks({ id, turn, prompt, model, settings, refs, placeholderParts, extra });
      } catch (error) {
        this.submitting--;
        this.loading = this.submitting > 0;
        this.error = networkText(error);
        if (id) {
          const fallbackParts = placeholderParts.map((part) => ({ ...part, status: "error", error: networkText(error) }));
          const fallbackMessages = [...(base || []), ...(userMsg ? [userMsg] : []), assistant(fallbackParts)];
          this.loaded[id].messages = fallbackMessages;
          this.saveLater(id);
        }
      } finally {
        this.imageActive--;
        this.loading = this.submitting > 0;
      }
    },

    /**
     * 后台把这一轮的多张任务提交给后端，并把占位卡片换成真实任务编号。
     * 与按钮转圈解耦：提交慢只影响卡片状态，不影响用户继续发下一批。
     */
    async createImageTasks({ id, turn, prompt, model, settings, refs, placeholderParts, extra }) {
      let parts = [];
      let submitError = null;
      try {
        // 多张提交用 allSettled 收口：部分成功时只把失败的那几张标错，
        // 否则一张 429 会把已经在跑、已经扣额度的任务一起标成失败，用户重试就多出一批图。
        const created = [];
        let first = null;
        try {
          first = await this.submitImage(prompt, model, settings, refs);
          created.push(first);
        } catch (error) {
          submitError = error;
        }
        if (first) {
          const rest = await Promise.allSettled(Array.from({ length: settings.count - 1 }, () => this.submitImage(prompt, model, settings, refs, first.history_id || first.id, first.turn_id || first.id)));
          for (const result of rest) {
            if (result.status === "fulfilled") created.push(result.value);
            else submitError = submitError || result.reason;
          }
        }
        if (!created.length) throw submitError || new Error("提交失败");
        const ids = created.map((task) => String(task.id));
        parts = Array.from({ length: settings.count }, (_, index) => created[index]
          ? imagePart(created[index], index + 1, settings.count, settings.ratio)
          : { ...placeholderParts[index], status: "error", error: submitError ? networkText(submitError) : "提交失败" });
        // 只替换这一轮的助手消息：用户可能在提交期间又发了一轮，整段覆盖会把新的一轮冲掉。
        const messages = this.loaded[id].messages;
        const at = messages.findIndex((message) => message.image_turn?.token === turn.token);
        if (at >= 0) messages[at] = { ...messages[at], content: parts };
        else messages.push({ role: "assistant", content: parts, image_turn: turn });
        this.loaded[id].messages = messages;
        this.loaded[id].extra = { ...extra, image_task_ids: ids };
        this.saveLater(id);
        // 平滑滚到底的过程中不要硬跳打断，交给 smoothPin 的分段校准收尾
        if (Date.now() >= (this.smoothUntil || 0)) this.scrollToBottom("auto");
        // 一拿到任务编号就开查进度，不等保存写完——保存慢不会再拖住进度显示。
        this.poll(id);
      } catch (error) {
        const message = networkText(error);
        this.error = message;
        // 提交的响应丢了（服务器重启、网络切换）不代表任务没建：立刻按「提示词 + 提交时间」
        // 去后端认领一次，能找回就直接接着查进度，别让已经扣了额度的图变成一张报错卡。
        await this.claimOrphans(id).catch(() => {});
        const turnMessage = (this.loaded[id]?.messages || []).find((item) => item.image_turn?.token === turn.token);
        const adoptedParts = turnMessage ? this.parts(turnMessage, "image_task") : [];
        if (adoptedParts.some((part) => isRealTaskId(part.task_id))) {
          this.poll(id);
          return;
        }
        // 认领不到就按失败展示；任务真的建好了，下次进入这条记录时 claimOrphans 还会再试一次。
        const fallbackParts = parts.length ? parts : placeholderParts.map((part) => ({ ...part, status: "error", error: message }));
        const messages = this.loaded[id]?.messages || [];
        const at = messages.findIndex((item) => item.image_turn?.token === turn.token);
        if (at >= 0) messages[at] = { ...messages[at], content: fallbackParts };
        this.saveLater(id);
      }
    },

    /**
     * 会话里还需要对账的任务编号：只问 success 之外的；真实编号的 error 卡也要问，
     * 因为前端可能只是保存/请求失败被误标，后端其实已经出图。
     */
    pendingIds(id) {
      const record = this.loaded[id];
      if (!record) return [];
      return record.messages.flatMap((message) => this.parts(message, "image_task")).filter((part) => part.status !== "success" && !(part.status === "error" && part.confirmed) && isRealTaskId(part.task_id)).map((part) => part.task_id);
    },

    /**
     * 轮询会话里未结束的生图任务直到全部结束。
     * 三条约束：页面不可见时不发请求；刚提交的 20 秒内 1.5 秒一轮、之后 3 秒；
     * 进度只改内存，任务收尾才写一次库——过程中不再整条会话来回搬，进度才跟得上。
     */
    async poll(id) {
      if (this.polling.has(id)) return;
      this.polling.add(id);
      let dirty = false;
      const startedAt = Date.now();
      try {
        while (!this.gone) {
          if (this.activeId !== id) break;
          if (!pageRuntime.visible) {
            await waitVisible(1000);
            continue;
          }
          // 只有 success 才不再对账：真实 task_id 的 error 卡也要继续查，
          // 因为前端可能只是保存/请求失败被误标，后端其实已经出图。
          const ids = this.pendingIds(id);
          if (!ids.length) break;
          let found;
          try {
            found = new Map((await api(`/api/tasks?ids=${ids.join(",")}`)).items.map((task) => [String(task.id), task]));
          } catch (pollError) {
            // 轮询请求被网络/超时打断时不中断整轮，下一轮继续重试；后端任务仍在继续。
            await sleep(uiConfig.taskPollSecs * 1000);
            continue;
          }
          let changed = false;
          let freshSuccess = false;
          const messages = this.loaded[id].messages.map((message) => {
            const oldParts = this.parts(message, "image_task");
            if (!oldParts.some((part) => found.has(part.task_id))) return message;
            return { ...message, content: message.content.map((part) => {
              if (!found.has(part.task_id)) return part;
              const next = imagePart(found.get(part.task_id), part.index, part.total, part.ratio);
              if (!sameImagePart(part, next)) changed = true;
              if (next.status === "success" && part.status !== "success") freshSuccess = true;
              return next;
            }) };
          });
          if (changed) {
            // 只改界面，不写库：写库留到任务收尾，避免每跳一次进度就把整条会话搬一遍。
            this.loaded[id].messages = messages;
            dirty = true;
            if (freshSuccess) {
              this.hydrateImages(messages);
              this.pinBottom();
            } else if (this.stick) {
              this.pinBottom(false);
            }
          }
          // 刚提交的头 20 秒用 1.5 秒一轮：先让你看到真的开始跑了；之后回到 3 秒，不白耗服务器。
          await sleep(Date.now() - startedAt < 20000 ? 1500 : uiConfig.taskPollSecs * 1000);
        }
        if (dirty) await this.enqueueSave(id).catch(() => {});
        this.loadQuota();
      } catch (error) {
        // 离开会话后后台轮询报错不打断当前页面。
        if (this.activeId === id) this.error = error.message;
      } finally {
        this.polling.delete(id);
        // 收尾那一瞬间可能刚好有新任务进来（点了重新生成），自查一次，避免没人接手。
        if (this.activeId === id && !this.gone && this.pendingIds(id).length) setTimeout(() => this.poll(id), 800);
      }
    },

    /** 整轮重生成：这一轮不管几张，全部按原提示词/参考图/设置重新提交一遍，旧图保留。 */
    async retryTurn(messageIndex, message) {
      const id = this.activeId;
      const turn = message?.image_turn;
      const oldParts = turn ? this.parts(message, "image_task") : [];
      if (!turn || !oldParts.length) return;
      const key = `${id}:${messageIndex}`;
      if (retryingTurns.has(key)) return;
      retryingTurns.add(key);
      const count = Math.max(1, oldParts.length || turn.settings.count || 1);
      const placeholders = Array.from({ length: count }, (_, index) => ({
        type: "image_task", task_id: `pending-${uid()}`, index: index + 1, total: count, ratio: turn.settings.ratio, status: "queued", progress: "重新生成中", error: "", url: null,
      }));
      // 不覆盖旧图：在同一轮下面追加一组新卡片，生成完旧图还在。
      const assistant = { role: "assistant", content: placeholders, image_turn: turn };
      const at = this.loaded[id].messages.push(assistant) - 1;
      toast("重新生成", "success");
      this.scrollToBottom("auto");
      let submitError = null;
      try {
        const refs = turn.references.map((ref) => ({ ...ref })).filter((ref) => ref && ref.url);
        if (turn.references_omitted) toast("旧轮次的参考图已省略，这轮按原提示词重画");
        const created = [];
        let first = null;
        try {
          first = await this.submitImage(turn.prompt, turn.model, turn.settings, refs);
          created.push(first);
        } catch (error) {
          submitError = error;
        }
        if (first) {
          const rest = await Promise.allSettled(Array.from({ length: count - 1 }, () => this.submitImage(turn.prompt, turn.model, turn.settings, refs, first.history_id || first.id, first.turn_id || first.id)));
          for (const result of rest) {
            if (result.status === "fulfilled") created.push(result.value);
            else submitError = submitError || result.reason;
          }
        }
        if (!created.length) throw submitError || new Error("提交失败");
        const ids = created.map((task) => String(task.id));
        assistant.content = Array.from({ length: count }, (_, index) => created[index]
          ? imagePart(created[index], index + 1, count, turn.settings.ratio)
          : { ...placeholders[index], status: "error", error: submitError?.message || "提交失败" });
        this.loaded[id].messages[at] = assistant;
        this.loaded[id].extra = { image_settings: turn.settings, image_task_ids: ids };
        this.saveLater(id);
        this.poll(id);
      } catch (error) {
        this.error = error.message;
        assistant.content = placeholders.map((part) => ({ ...part, status: "error", error: error.message, confirmed: true }));
        this.loaded[id].messages[at] = assistant;
        this.saveLater(id);
      } finally {
        retryingTurns.delete(key);
      }
    },

    async retryTask(messageIndex, failed, turn) {
      if (retrying.has(failed.task_id)) return;
      retrying.add(failed.task_id);
      const id = this.activeId;
      this.error = "";
      // 只改内存，不写库：进度由 poll 统一对账，收尾才落一次盘。
      const replace = (taskId, part) => {
        const message = this.loaded[id]?.messages[messageIndex];
        if (!message) return;
        message.content = message.content.map((item) => item.task_id === taskId ? part : item);
      };
      // 先把这张卡改成“排队中”：后端慢的时候，点下去也要立刻有反应。
      const placeholder = { ...failed, task_id: `pending-${uid()}`, status: "queued", progress: "重新提交中", error: "", confirmed: false, url: null };
      this.loaded[id].messages[messageIndex].content = this.loaded[id].messages[messageIndex].content.map((item) => item.task_id === failed.task_id ? placeholder : item);
      toast("重新生成", "success");
      try {
        const previous = isRealTaskId(failed.task_id) ? (await api(`/api/tasks?ids=${failed.task_id}`)).items[0] : undefined;
        // 参考图只用 url 提交，不需要重新下载成 base64，这一步省掉能快好几秒。
        const refs = turn.references.map((ref) => ({ ...ref })).filter((ref) => ref && ref.url);
        if (turn.references_omitted) toast("旧轮次的参考图已省略，这张按原提示词重画");
        const part = imagePart(await this.submitImage(turn.prompt, turn.model, turn.settings, refs, previous?.history_id || previous?.id, previous?.turn_id || previous?.id), failed.index, failed.total, failed.ratio);
        replace(placeholder.task_id, part);
        this.saveLater(id);
        this.poll(id);
      } catch (error) {
        this.error = error.message;
        replace(placeholder.task_id, { ...placeholder, status: "error", error: error.message, confirmed: true });
        this.saveLater(id);
      } finally {
        retrying.delete(failed.task_id);
        this.loading = retrying.size > 0;
      }
    },

    /** 把图片记录的提示词、参考图和设置放回输入框。 */
    async reuseTurn(turn) {
      try {
        this.setMode("image");
        this.images = await Promise.all(turn.references.map((ref) => fromUrl(ref.url, ref.name)));
        this.input = turn.prompt;
        this.model = turn.model;
        this.settings = { ...turn.settings };
        this.saveDraft();
      } catch (error) {
        this.error = error.message;
      }
    },

    async addToEdit(url, name, turn) {
      try {
        if (this.images.some((image) => image.url === url)) {
          toast("这张图已经在参考素材里了", "success");
          return;
        }
        this.setMode("image");
        const preview = await downscale(url, 768).catch(() => url);
        this.images.push({ ...(await fromUrl(url, name)), preview });
        if (turn) {
          this.model = turn.model;
          this.settings = { ...turn.settings };
        }
        this.saveDraft();
        toast("已放进参考图，写一句要改哪里就能重画", "success");
      } catch (error) {
        this.error = error.message;
      }
    },

    setRatio(ratio) {
      this.settings.ratio = ratio;
    },

    positionComposerPop(button, panel) {
      if (!button || !panel) return;
      placeComposerPop(button, panel);
      requestAnimationFrame(() => placeComposerPop(button, panel, 1));
    },

    text: (message) => typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).join(""),
    parts: (message, type) => Array.isArray(message.content) ? message.content.filter((part) => part.type === type) : [],

    promptKey(index) { return `${this.activeId || "new"}-${index}`; },
    isPromptOpen(index) { return !!this.promptOpen[this.promptKey(index)]; },
    togglePrompt(index) { const key = this.promptKey(index); this.promptOpen[key] = !this.promptOpen[key]; },
    isLongPrompt(text) { return Boolean(text) && (text.length > 120 || /\r?\n/.test(text)); },
    isDuplicatePrompt(message, index) {
      const current = (this.text(message) || "").trim();
      if (!current) return false;
      for (let i = 0; i < index; i++) {
        const earlier = this.messages[i];
        if (earlier.role === "user" && (this.text(earlier) || "").trim() === current) return true;
      }
      return false;
    },

    openImage(message, part) {
      const done = this.parts(message, "image_task").filter((item) => item.url);
      lightbox(done.map((item) => ({ src: item.url })), done.indexOf(part));
    },

    turnMeta(turn) {
      // 老记录或外部写入的会话可能没有 settings，缺字段就少显示一段，别让整页报错
      const settings = turn && turn.settings ? turn.settings : {};
      const pieces = [turn && turn.model, settings.ratio, settings.count ? `${settings.count} 张` : ""].filter(Boolean);
      return pieces.join(" · ") || "生图";
    },

    elapsed(part) {
      const start = dayjs(part.started_at || part.created_at).valueOf();
      if (!Number.isFinite(start)) return part.elapsed_seconds || 0;
      return Math.max(0, (this.now - start) / 1000);
    },

    taskMeta(part) {
      // duration_ms 缺失时（老记录、异常收尾）不显示 NaN，退回按起止时间估算。
      if (part.status === "success") {
        const ms = Number.isFinite(part.duration_ms) ? part.duration_ms : this.elapsed(part) * 1000;
        return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
      }
      if (part.status === "running" || part.status === "queued") return `${this.elapsed(part).toFixed(1)}s`;
      return part.status === "error" ? "生成失败" : "等待中";
    },

    lightbox,
    thumbUrl,
    imageTick: 0,
    stick: true,
    pinning: 0,
    intentBound: false,
    layoutWatch: null,
    /** 用户是否主动滑动过（手指/滚轮）：只有这种情况才真正放弃贴底 */
    userScrolled: false,

    /** 图片优先用本地缓存那一份：平台重启把图删了，只要这台设备看过就还能显示。 */
    imageSrc(url) {
      this.imageTick;
      if (!url) return url;
      // 参考图存的是 /api/uploads 短地址：<img> 带不了登录头，得先换成 Blob 地址。
      if (isUploadUrl(url)) {
        if (this.media[url] !== undefined) return this.media[url];
        this.media[url] = "";
        fetchMediaBlob(url).then((blob) => { this.media[url] = URL.createObjectURL(blob); }).catch(() => {});
        return "";
      }
      const thumb = thumbUrl(url);
      return localImages.get(thumb) || localImages.get(url) || thumb;
    },

    /** 把这条会话的缩略图灌进内存缓存：有本地文件直接用，没有就顺手存一份。 */
    async hydrateImages(messages) {
      const urls = [];
      (messages || []).forEach((message) => this.parts(message, "image_task").forEach((part) => {
        if (part.status === "success" && part.url) urls.push(part.url);
      }));
      // 只处理最近 12 张：一次打开不要把 0.5 核占满
      for (const url of urls.slice(-12)) {
        const thumb = thumbUrl(url);
        if (localImages.has(thumb)) continue;
        const blob = await cacheStore.get(thumb, "images");
        if (blob) {
          this.rememberImage(thumb, URL.createObjectURL(blob));
          this.imageTick++;
          continue;
        }
        try {
          const response = await fetch(thumb);
          if (!response.ok) continue;
          const data = await response.blob();
          if (data.size > 900 * 1024) continue;
          this.rememberImage(thumb, URL.createObjectURL(data));
          this.imageTick++;
          if ((await cacheStore.count("images")) < IMAGE_CACHE_LIMIT) cacheStore.put(thumb, data, "images");
        } catch {
          // 拉不到就继续用网络地址，不影响显示
        }
      }
    },

    /** 记一张本地图片地址；超过上限就把最早的那张释放掉，内存不会一直涨。 */
    rememberImage(key, src) {
      localImages.set(key, src);
      while (localImages.size > 300) {
        const oldest = localImages.keys().next().value;
        const old = localImages.get(oldest);
        localImages.delete(oldest);
        if (old && old.startsWith("blob:")) URL.revokeObjectURL(old);
      }
    },

    /** 会话和记录列表写进本地：下次打开先读这里，不用等网络。 */
    cacheRecord(id) {
      const record = this.loaded[id];
      if (!record) return;
      // 一定要转成纯 JSON 再存：直接塞 Vue 的响应式代理，IndexedDB 会报 DataCloneError 且静默失败
      const snapshot = JSON.parse(JSON.stringify({ id: record.id, title: record.title, type: record.type, model: record.model, messages: slimConversation(record.messages), extra: record.extra }));
      cacheStore.put(String(id), snapshot);
      cacheStore.put("list", this.list.map(({ id: itemId, title, type }) => ({ id: itemId, title, type })), "meta");
    },

    async clearLocalCache() {
      if (!await confirmDialog({ title: "清理本地缓存", text: "只清掉这台设备缓存的历史和图片，服务器上的记录不受影响。确定清理吗？", ok: "清理" })) return;
      await cacheStore.clear();
      localImages.forEach((src) => URL.revokeObjectURL(src));
      localImages.clear();
      this.imageTick++;
      toast("本地缓存已清理", "success");
    },

    /** 点生图后先平滑滚下去，动画走完再校准一次，不做瞬间跳转。 */
    smoothPin() {
      const el = this.streamEl || document.querySelector(".chat-stream");
      if (!el) return;
      this.stick = true;
      this.userScrolled = false;
      this.smoothUntil = Date.now() + 1000;
      this.$nextTick(() => {
        requestAnimationFrame(() => {
          el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
          this.showScroll = false;
        });
      });
      // 分段校准：卡片是逐层长高的（占位 → 真实任务 → 出图），
      // 只要用户没主动滑动，就一直把它送到最底部，中途撑高也不会停半屏。
      [620, 980, 1450, 2100].forEach((ms) => setTimeout(() => {
        if (this.userScrolled) return;
        if (el.scrollHeight - el.scrollTop - el.clientHeight <= 1) return;
        el.scrollTo({ top: el.scrollHeight, behavior: ms < 1450 ? "smooth" : "auto" });
        this.stick = true;
        this.lastTop = el.scrollTop;
        this.pinning = Date.now();
      }, ms));
    },

    /** 贴到底部：立刻一次，再在布局稳定后补几次，图加载完也不会差半屏。 */
    pinBottom(delays = true) {
      const el = this.streamEl || document.querySelector(".chat-stream");
      if (!el) return;
      // 用户已经自己滑上去了就别把人拽回来
      if (this.userScrolled) return;
      const toBottom = () => { el.scrollTop = el.scrollHeight; this.lastTop = el.scrollTop; this.showScroll = false; this.pinning = Date.now(); };
      this.$nextTick(() => {
        toBottom();
        requestAnimationFrame(toBottom);
      });
      if (!delays) return;
      [80, 240, 600].forEach((ms) => setTimeout(() => {
        if (this.stick && Date.now() >= (this.smoothUntil || 0)) toBottom();
      }, ms));
    },

    /**
     * 用户只要动了一下（滚轮、触摸、拖动、按键），就立刻交出滚动权：
     * 之后新内容再多也不把人拽回底部，直到他自己滚回最下面。
     */
    bindScrollIntent(el) {
      if (this.intentBound) return;
      this.intentBound = true;
      const release = () => { this.stick = false; this.userScrolled = true; };
      ["wheel", "touchstart", "touchmove", "pointerdown", "keydown"].forEach((name) => {
        el.addEventListener(name, release, { passive: true, capture: true });
      });
    },

    /**
     * 只在挂载时绑定一次：之前用 x-effect 每次渲染都跑，pinBottom 里写的状态
     * 又会触发 effect 再跑，形成"一直贴底"的自激循环，手指一滑就被拽回去。
     */
    initStream(el) {
      this.streamEl = el;
      this.bindScrollIntent(el);
      this.watchLayout(el);
      this.onChatScroll(el);
    },

    /** 输入框变高、图片加载完成都会改变可视高度：跟着重新贴底，避免最后一张被挡一半。 */
    watchLayout(el) {
      if (typeof ResizeObserver !== "function" || this.layoutWatch) return;
      const dock = document.querySelector(".chat-dock");
      const thread = el.querySelector(".chat-thread");
      this.layoutWatch = new ResizeObserver(() => {
        if (this.userScrolled || !this.stick || Date.now() < (this.smoothUntil || 0)) return;
        this.pinBottom(false);
      });
      // 除了输入框和内容，滚动视口本身（手机键盘收起、横竖屏切换）变化时也要重新贴底
      [dock, thread, el].forEach((target) => { if (target) this.layoutWatch.observe(target); });
    },

    onChatScroll(el) {
      this.streamEl = el;
      const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
      this.showScroll = gap > el.clientHeight / 2;
      const moved = el.scrollTop;
      // 程序自己触发的平滑滚动途中，gap 天然大于 0，不能当成"用户离开底部"，
      // 否则滚动还没走完就交出了跟随权，最后停在半屏。
      if (Date.now() < (this.smoothUntil || 0) && !this.userScrolled) {
        this.lastTop = moved;
        return;
      }
      const up = typeof this.lastTop === "number" && moved < this.lastTop - 2;
      this.lastTop = moved;
      // 手指往上翻（位置变小）就一定交出滚动权，手机上也不靠触摸事件兜底
      if (up) {
        this.stick = false;
        this.userScrolled = true;
        return;
      }
      // 只有真正贴到底才恢复跟随；留 12px 容差，避免小数像素把跟随关掉
      if (gap < 12) {
        this.stick = true;
        return;
      }
      this.stick = false;
    },

    scrollToBottom(behavior = "smooth") {
      const el = this.streamEl || document.querySelector(".chat-stream");
      if (!el) return;
      this.stick = true;
      this.userScrolled = false;
      const scrollBehavior = ["smooth", "auto", "instant"].includes(behavior) ? behavior : "smooth";
      this.$nextTick(() => {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          el.scrollTo({ top: el.scrollHeight, behavior: scrollBehavior });
          this.showScroll = false;
        }));
      });
    },
  };
});

/* ---------- 页面：accounts ---------- */
/** 远程来源：key 为列表字段，items 为远程账号路径与字段，body 为导入时的请求字段。 */
const SOURCES = {
  cpa: { key: "pools", path: "/api/cpa/pools", items: "files", body: "names" },
  sub2api: { key: "servers", path: "/api/sub2api/servers", items: "accounts", body: "account_ids" },
};

const JOB_STATUS = { pending: ["排队中", "badge-info"], running: ["导入中", "badge-info"], completed: ["已完成", "badge-success"], failed: ["失败", "badge-error"] };

const importText = (data) => `新增 ${data.added} 个，跳过 ${data.skipped} 个${data.errors.length ? `，失败 ${data.errors.length} 个：${data.errors[0].error}` : ""}`;

const accountOf = (raw) => raw.access_token || raw.accessToken ? { ...raw, access_token: raw.access_token || raw.accessToken, accessToken: undefined } : null;

Alpine.data("accounts", () => {
  const timers = {};

  return {
    tab: "accounts",
    statuses: { 正常: "badge-success", 限流: "badge-warning", 异常: "badge-error", 禁用: "badge-neutral" },
    jobStatus: JOB_STATUS,

    summary: null,
    items: [],
    types: [],
    total: 0,
    page: 1,
    size: 10,
    query: "",
    type: "",
    status: "",
    loading: true,
    selected: [],
    busy: "",
    models: { open: false, loading: false, items: [] },
    detail: null,
    detailTab: "info",
    edit: { open: false, account: null, status: "", proxy: "", saving: false, testing: false },
    imp: { open: false, method: "menu", tokens: "", session: "", codex: "", email: "", oauth: null, callback: "", starting: false, submitting: false },

    pools: null,
    servers: null,
    syncing: "",
    poolForm: { open: false },
    serverForm: { open: false },
    browser: { open: false, kind: "cpa", source: null, rows: [], selected: [], query: "", page: 1, size: 50, starting: false },

    init() {
      this.loadAccounts();
      this.$watch("tab", (tab) => {
        Object.values(timers).forEach(clearTimeout);
        tab === "accounts" ? this.loadAccounts() : this.loadSources(tab);
      });
      this.$watch("query", () => this.reload());
      this.$watch("type", () => this.reload());
      this.$watch("status", () => this.reload());
    },

    destroy() {
      Object.values(timers).forEach(clearTimeout);
    },

    /* ---------- 账号 ---------- */
    async loadAccounts() {
      this.loading = true;
      const params = new URLSearchParams({ page: this.page, page_size: this.size, query: this.query, type: this.type, status: this.status });
      try {
        const [summary, data] = await Promise.all([api("/api/accounts/summary"), api(`/api/accounts?${params}`)]);
        Object.assign(this, { summary, items: data.items, types: data.types, total: data.total, selected: [] });
      } catch (error) {
        toast(error.message);
      } finally {
        this.loading = false;
      }
    },

    reload() {
      this.page = 1;
      this.loadAccounts();
    },

    get metrics() {
      const { total, active, limited, abnormal, disabled, quota, inflight } = this.summary;
      return [
        { label: "账号总数", icon: "users-round", value: total, meta: `禁用 ${disabled}` },
        { label: "正常账号", icon: "circle-check", value: active, meta: `限流 ${limited} · 异常 ${abnormal}` },
        { label: "剩余额度", icon: "coins", value: quota, meta: "全部账号合计" },
        { label: "进行中", icon: "activity", value: inflight, meta: "正在生成的图片" },
      ];
    },

    get abnormal() {
      return this.items.filter((item) => item.status === "异常");
    },

    get allSelected() {
      return this.items.length > 0 && this.selected.length === this.items.length;
    },

    resetText(value) {
      if (!value) return "—";
      const seconds = dayjs(value).diff(dayjs(), "second");
      if (seconds <= 0) return "已恢复";
      const pad = (number) => String(number).padStart(2, "0");
      return `${Math.floor(seconds / 3600)}h:${pad(Math.floor(seconds % 3600 / 60))}m`;
    },

    mask: (value) => `${value.slice(0, 28)}…${value.slice(-14)}`,

    async remove(tokens, title) {
      if (!await confirmDialog({ title, text: "删除后无法恢复。", ok: "删除" })) return;
      this.busy = "delete";
      try {
        await api("/api/accounts", { method: "DELETE", body: { tokens } });
        await this.loadAccounts();
      } catch (error) {
        toast(error.message);
      } finally {
        this.busy = "";
      }
    },

    async queryAll() {
      this.busy = "quota";
      try {
        const data = await api("/api/accounts/quota", { method: "POST" });
        if (data.errors.length) toast(`${data.queried} 个账号已更新，${data.errors.length} 个失败：${data.errors[0].error}`);
        await this.loadAccounts();
      } catch (error) {
        toast(error.message);
      } finally {
        this.busy = "";
      }
    },

    async refreshQuota(account) {
      this.busy = account.access_token;
      try {
        await api("/api/accounts/quota/refresh", { method: "POST", body: { access_token: account.access_token } });
        await this.loadAccounts();
      } catch (error) {
        toast(error.message);
      } finally {
        this.busy = "";
      }
    },

    async loadModels(refresh) {
      this.models.open = true;
      this.models.loading = true;
      try {
        this.models.items = (await api(`/v1/models${refresh ? "?refresh=true" : ""}`)).data;
      } catch (error) {
        toast(error.message);
      } finally {
        this.models.loading = false;
      }
    },

    openEdit(account) {
      this.edit = { open: true, account, status: account.status, proxy: account.proxy, saving: false, testing: false };
    },

    async testProxy() {
      this.edit.testing = true;
      try {
        const { result } = await api("/api/proxy/test", { method: "POST", body: { url: this.edit.proxy } });
        result.ok ? toast(`代理可用，耗时 ${result.latency_ms} ms，状态码 ${result.status}`, "info") : toast(`代理不可用：${result.error}`);
      } catch (error) {
        toast(error.message);
      } finally {
        this.edit.testing = false;
      }
    },

    async saveEdit() {
      this.edit.saving = true;
      try {
        await api("/api/accounts/update", { method: "POST", body: { access_token: this.edit.account.access_token, status: this.edit.status, proxy: this.edit.proxy } });
        this.edit.open = false;
        await this.loadAccounts();
      } catch (error) {
        toast(error.message);
      } finally {
        this.edit.saving = false;
      }
    },

    /* ---------- 导入 ---------- */
    get importTitle() {
      return { menu: "导入账号", oauth: "登录已有账号", token: "导入 Access Token", session: "导入 Session JSON", codex: "导入 Codex 认证 JSON", files: "导入账号 JSON 文件" }[this.imp.method];
    },

    get tokenList() {
      return this.imp.tokens.split(/\r?\n/).filter(Boolean);
    },

    openImport() {
      this.imp = { open: true, method: "menu", tokens: "", session: "", codex: "", email: "", oauth: null, callback: "", starting: false, submitting: false };
    },

    async exportAccounts() {
      try {
        const blob = await api.blob("/api/accounts/export");
        saveBlob(blob, "accounts.json");
      } catch (error) {
        toast(error.message);
      }
    },

    gotoSource(tab) {
      this.imp.open = false;
      this.tab = tab;
    },

    async submitImport(path, body) {
      this.imp.submitting = true;
      try {
        const data = await api(path, { method: "POST", body });
        this.imp.open = false;
        toast(importText(data), data.errors.length ? "error" : "info");
        await this.loadAccounts();
      } catch (error) {
        toast(error.message);
      } finally {
        this.imp.submitting = false;
      }
    },

    importTyped() {
      try {
        const { method, session, codex } = this.imp;
        if (method === "token") return this.submitImport("/api/accounts", this.tokenList.map((access_token) => ({ access_token })));
        if (method === "session") return this.submitImport("/api/accounts", [{ access_token: JSON.parse(session).accessToken }]);
        if (method === "codex") return this.submitImport("/api/accounts", [accountOf(JSON.parse(codex))]);
        return this.submitImport("/api/accounts/oauth/finish", { session_id: this.imp.oauth.session_id, callback: this.imp.callback });
      } catch (error) {
        toast(`内容格式不正确：${error.message}`);
      }
    },

    async readTxt(event) {
      const file = event.target.files[0];
      event.target.value = "";
      this.imp.tokens = [...this.tokenList, ...(await file.text()).split(/\r?\n/).filter(Boolean)].join("\n");
    },

    async readJsonFiles(event) {
      const files = [...event.target.files];
      event.target.value = "";
      try {
        const results = await Promise.all(files.map(async (file) => {
          const value = JSON.parse(await file.text());
          const list = Array.isArray(value) ? value : accountOf(value) ? [value] : value.accounts ?? value.items ?? [];
          return list.map(accountOf).filter(Boolean);
        }));
        const accounts = results.flat();
        const failed = results.filter((list) => !list.length).length;
        if (!accounts.length) return toast("所选文件中没有可导入的账号");
        if (await confirmDialog({ title: "确认导入", text: `识别到 ${accounts.length} 个账号${failed ? `，${failed} 个文件未识别` : ""}。`, ok: "导入", danger: false })) await this.submitImport("/api/accounts", accounts);
      } catch (error) {
        toast(`读取文件失败：${error.message}`);
      }
    },

    async startOAuth() {
      this.imp.starting = true;
      try {
        this.imp.oauth = await api("/api/accounts/oauth/start", { method: "POST", body: { email_hint: this.imp.email } });
        this.imp.callback = "";
        open(this.imp.oauth.authorize_url, "_blank", "noopener,noreferrer");
      } catch (error) {
        toast(error.message);
      } finally {
        this.imp.starting = false;
      }
    },

    /* ---------- 远程来源 ---------- */
    get sources() {
      return this[SOURCES[this.tab].key];
    },

    async loadSources(tab) {
      const { key, path } = SOURCES[tab];
      try {
        this[key] = (await api(path))[key];
        this.watchJobs(tab);
      } catch (error) {
        toast(error.message);
      }
    },

    watchJobs(tab) {
      clearTimeout(timers[tab]);
      if (this[SOURCES[tab].key].some((item) => ["pending", "running"].includes(item.import_job?.status))) timers[tab] = setTimeout(() => this.loadSources(tab), 1500);
    },

    progress: (job) => job.total ? Math.round(job.completed / job.total * 100) : 0,

    openSourceForm(item) {
      if (this.tab === "cpa") {
        this.poolForm = { open: true, id: item?.id ?? "", name: item?.name ?? "", base_url: item?.base_url ?? "", secret: "", show: false, saving: false };
        return;
      }
      this.serverForm = { open: true, id: item?.id ?? "", name: item?.name ?? "", base_url: item?.base_url ?? "", auth: item?.has_api_key ? "api_key" : "password", email: item?.email ?? "", password: "", api_key: "", group_id: item?.group_id ?? "", show: false, groups: null, loadingGroups: false, saving: false };
    },

    async savePool() {
      const form = this.poolForm;
      form.saving = true;
      try {
        const body = { name: form.name, base_url: form.base_url, ...(form.secret && { secret_key: form.secret }) };
        this.pools = (await api(form.id ? `/api/cpa/pools/${form.id}` : "/api/cpa/pools", { method: "POST", body })).pools;
        form.open = false;
      } catch (error) {
        toast(error.message);
      } finally {
        form.saving = false;
      }
    },

    async saveServer() {
      const form = this.serverForm;
      const password = form.auth === "password";
      form.saving = true;
      try {
        const body = form.id
          ? { name: form.name, base_url: form.base_url, group_id: form.group_id, ...(password ? { email: form.email, api_key: "", ...(form.password && { password: form.password }) } : { email: "", password: "", ...(form.api_key && { api_key: form.api_key }) }) }
          : { name: form.name, base_url: form.base_url, group_id: form.group_id, email: password ? form.email : "", password: password ? form.password : "", api_key: password ? "" : form.api_key };
        this.servers = (await api(form.id ? `/api/sub2api/servers/${form.id}` : "/api/sub2api/servers", { method: "POST", body })).servers;
        form.open = false;
      } catch (error) {
        toast(error.message);
      } finally {
        form.saving = false;
      }
    },

    async loadGroups() {
      const form = this.serverForm;
      form.loadingGroups = true;
      try {
        const { groups } = await api(`/api/sub2api/servers/${form.id}/groups`);
        if (!groups.length) toast("对方服务没有配置分组", "info");
        form.groups = groups.length ? groups : null;
      } catch (error) {
        toast(error.message);
      } finally {
        form.loadingGroups = false;
      }
    },

    groupLabel: (group) => `${group.name || `分组 ${group.id}`}${group.platform ? `（${group.platform}）` : ""}${group.account_count ? ` · ${group.active_account_count}/${group.account_count}` : ""}`,

    async removeSource(item) {
      if (!await confirmDialog({ title: "删除连接", text: `删除「${item.name || item.base_url}」后，已导入的账号不受影响。`, ok: "删除" })) return;
      const { key, path } = SOURCES[this.tab];
      try {
        this[key] = (await api(`${path}/${item.id}`, { method: "DELETE" }))[key];
      } catch (error) {
        toast(error.message);
      }
    },

    async browse(item) {
      this.syncing = item.id;
      try {
        this.browser = { open: false, kind: this.tab, source: item, rows: [], total: 0, selected: [], query: "", page: 1, size: 50, starting: false };
        if (this.tab === "cpa") this.browser.rows = (await api(`/api/cpa/pools/${item.id}/files`)).files.map((file) => ({ key: file.name, title: file.email || file.name, meta: file.name }));
        else await this.loadBrowser();
        this.browser.open = true;
      } catch (error) {
        toast(error.message);
      } finally {
        this.syncing = "";
      }
    },

    /** Sub2API 账号太多，按页向对方服务读取；CPA 文件少，一次读完后本地筛选。 */
    async loadBrowser() {
      const { source, page, size, query } = this.browser;
      const { accounts, total } = await api(`/api/sub2api/servers/${source.id}/accounts?page=${page}&size=${size}&search=${encodeURIComponent(query)}`);
      const rows = accounts.map((account) => ({ key: String(account.id), title: account.email || account.name || account.id, meta: `ID ${account.id}${account.expires_at ? ` · ${dayjs(account.expires_at).format("YYYY-MM-DD HH:mm")} 过期` : ""}`, plan: account.plan_type, status: account.status }));
      Object.assign(this.browser, { rows, total });
    },

    async reloadBrowser() {
      if (this.browser.kind === "cpa") return;
      try {
        await this.loadBrowser();
      } catch (error) {
        toast(error.message);
      }
    },

    get browserTotal() {
      return this.browser.kind === "cpa" ? this.browserRows.length : this.browser.total;
    },

    get browserRows() {
      if (this.browser.kind !== "cpa") return this.browser.rows;
      const query = this.browser.query.toLowerCase();
      return this.browser.rows.filter((row) => `${row.title} ${row.meta} ${row.plan ?? ""}`.toLowerCase().includes(query));
    },

    get browserPage() {
      if (this.browser.kind !== "cpa") return this.browser.rows;
      const { page, size } = this.browser;
      return this.browserRows.slice((page - 1) * size, page * size);
    },

    get browserAll() {
      return this.browserRows.length > 0 && this.browserRows.every((row) => this.browser.selected.includes(row.key));
    },

    toggleBrowserAll() {
      const keys = this.browserRows.map((row) => row.key);
      this.browser.selected = this.browserAll ? this.browser.selected.filter((key) => !keys.includes(key)) : [...new Set([...this.browser.selected, ...keys])];
    },

    async startSourceImport(all) {
      const { kind, source, selected, query } = this.browser;
      const { key, path, body } = SOURCES[kind];
      this.browser.starting = true;
      try {
        const { import_job } = await api(`${path}/${source.id}/import`, { method: "POST", body: all ? { all: true, search: query } : { [body]: selected } });
        this[key] = this[key].map((item) => item.id === source.id ? { ...item, import_job } : item);
        this.browser.open = false;
        this.watchJobs(kind);
      } catch (error) {
        toast(error.message);
      } finally {
        this.browser.starting = false;
      }
    },
  };
});

/* ---------- 页面：keys ---------- */
Alpine.data("keys", () => ({
  items: [],
  loading: true,
  query: "",
  page: 1,
  size: 20,
  form: { open: false, id: "", name: "", key: "", plan: "free", route: "web", error: "", saving: false },

  async init() {
    await this.load();
  },

  async load() {
    try {
      this.items = (await api("/api/auth/users")).items;
    } catch (error) {
      toast(error.message);
    } finally {
      this.loading = false;
    }
  },

  get filtered() {
    return this.items.filter((item) => item.name.includes(this.query) || item.key.includes(this.query));
  },

  get paged() {
    return this.filtered.slice((this.page - 1) * this.size, this.page * this.size);
  },

  openForm(item) {
    this.form = { open: true, id: item?.id ?? "", name: item?.name ?? "", key: item?.key ?? "", plan: item?.plan ?? ["free"], route: item?.route ?? ["web"], error: "", saving: false };
  },

  async save() {
    this.form.saving = true;
    try {
      const body = { name: this.form.name, key: this.form.key, plan: this.form.plan, route: this.form.route };
      this.items = (await api(this.form.id ? `/api/auth/users/${this.form.id}` : "/api/auth/users", { method: "POST", body })).items;
      this.form.open = false;
    } catch (error) {
      this.form.error = error.message;
    } finally {
      this.form.saving = false;
    }
  },

  async toggle(item, enabled) {
    try {
      this.items = (await api(`/api/auth/users/${item.id}`, { method: "POST", body: { enabled } })).items;
    } catch (error) {
      toast(error.message);
      await this.load();
    }
  },

  async remove(item) {
    if (!await confirmDialog({ title: "删除密钥", text: `删除「${item.name || item.key}」后，使用它的调用会立即失效。`, ok: "删除" })) return;
    try {
      this.items = (await api(`/api/auth/users/${item.id}`, { method: "DELETE" })).items;
    } catch (error) {
      toast(error.message);
    }
  },
}));

/* ---------- 页面：gallery ---------- */
Alpine.data("gallery", () => ({
  items: [],
  storage: null,
  loading: true,
  busy: "",
  range: [],
  view: "card",
  page: 1,
  size: 12,
  selected: [],
  byDate: { open: false, date: "" },
  cleanup: { open: false, target: 500 },

  init() {
    this.load();
  },

  get filters() {
    const [start_date, end_date] = this.range;
    return { start_date, end_date };
  },

  get filtered() {
    return Boolean(this.range.length);
  },

  get paged() {
    return this.items.slice((this.page - 1) * this.size, this.page * this.size);
  },

  get pageSelected() {
    return this.paged.length > 0 && this.paged.every((item) => this.selected.includes(item.rel));
  },

  get allSelected() {
    return this.items.length > 0 && this.items.every((item) => this.selected.includes(item.rel));
  },

  async load() {
    this.loading = true;
    try {
      const [list, storage] = await Promise.all([api(`/api/images?${new URLSearchParams(Object.entries(this.filters).filter(([, value]) => value))}`), api("/api/images/storage")]);
      this.items = list.items;
      this.storage = storage;
      this.selected = this.selected.filter((rel) => list.items.some((item) => item.rel === rel));
      this.page = 1;
    } catch (error) {
      toast(error.message);
    } finally {
      this.loading = false;
    }
  },

  async run(name, task) {
    this.busy = name;
    try {
      await task();
    } catch (error) {
      toast(error.message);
    } finally {
      this.busy = "";
    }
  },

  toggle(rels, checked) {
    this.selected = checked ? [...new Set([...this.selected, ...rels])] : this.selected.filter((rel) => !rels.includes(rel));
  },

  preview(item) {
    lightbox(this.items.map((row) => ({ src: row.url, meta: `${fmtBytes(row.size)} · ${row.width} × ${row.height}` })), this.items.indexOf(item));
  },

  download(item) {
    this.run(`download:${item.rel}`, async () => saveBlob(await api.blob(`/api/images/download/${item.rel}`), item.name));
  },

  downloadSelected() {
    this.run("download", async () => saveBlob(await api.blob("/api/images/download", { method: "POST", body: { paths: this.selected } }), "images.zip"));
  },

  async remove(body, title, text) {
    if (!await confirmDialog({ title, text, ok: "删除" })) return;
    await this.run("delete", async () => {
      await api("/api/images/delete", { method: "POST", body });
      await this.load();
    });
  },

  async removeByDate() {
    await this.run("delete", async () => {
      await api("/api/images/delete", { method: "POST", body: { end_date: this.byDate.date, all_matching: true } });
      this.byDate.open = false;
      await this.load();
    });
  },

  compress() {
    this.run("compress", async () => {
      const result = await api("/api/images/storage/compress", { method: "POST" });
      toast(`已压缩 ${result.compressed} 张图片，节省 ${fmtBytes(result.saved_bytes)}`, "info");
      await this.load();
    });
  },

  async cleanupSpace() {
    await this.run("cleanup", async () => {
      const result = await api(`/api/images/storage/cleanup-to-target?target_free_mb=${this.cleanup.target}&dry_run=false`, { method: "POST" });
      this.cleanup.open = false;
      toast(`已删除 ${result.removed} 张图片，释放 ${result.freed_mb} MB`, "info");
      await this.load();
    });
  },
}));

/* ---------- 页面：logs ---------- */
const LOG_STATUS = {
  running: { label: "调用中", title: "调用中", icon: "loader-circle", tone: "text-info", badge: "badge-info", bar: "progress-info" },
  failed: { label: "失败", title: "调用失败", icon: "circle-x", tone: "text-danger", badge: "badge-error", bar: "progress-error" },
  success: { label: "完成", title: "调用完成", icon: "circle-check", tone: "text-success", badge: "badge-success", bar: "progress-success" },
};

const LOG_FIELDS = {
  duration_ms: "耗时（毫秒）",
  endpoint: "调用地址",
  key_id: "令牌 ID",
  key_name: "令牌名称",
  model: "模型",
  request_text: "请求内容",
  role: "角色",
  stage: "当前阶段",
  started_at: "开始时间",
  status: "状态",
  updated_at: "更新时间",
};

Alpine.data("logs", () => {
  let timer;

  return {
    items: [],
    total: 0,
    page: 1,
    size: 10,
    range: [],
    selected: [],
    loading: true,
    error: "",
    auto: true,
    interval: "5",
    detail: null,
    detailTab: "overview",
    refreshedAt: "",
    label: (key) => LOG_FIELDS[key] ?? key,
    status: (log) => LOG_STATUS[log.detail.status],
    urls: (log) => log.detail.urls ?? [],
    thumb: (url) => url.replace("/images/", "/image-thumbnails/"),
    duration: (log) => log.detail.status === "running" ? Date.now() - dayjs(log.detail.started_at).valueOf() : log.detail.duration_ms,

    init() {
      this.load();
      this.schedule();
      this.$watch("auto", () => this.schedule());
      this.$watch("interval", () => this.schedule());
    },

    destroy() {
      clearInterval(timer);
    },

    schedule() {
      clearInterval(timer);
      if (this.auto) timer = setInterval(() => { if (pageRuntime.visible) this.load(); }, this.interval * 1000);
    },

    async load() {
      const [start_date, end_date] = this.range;
      try {
        const data = await api(`/api/logs?${new URLSearchParams(Object.entries({ start_date, end_date, page: this.page, page_size: this.size }).filter(([, value]) => value))}`);
        this.items = data.items;
        this.total = data.total;
        if (this.detail) this.detail = data.items.find((log) => log.id === this.detail.id) ?? this.detail;
        this.error = "";
        this.refreshedAt = dayjs().format("HH:mm:ss");
      } catch (error) {
        this.error = error.message;
      } finally {
        this.loading = false;
      }
    },

    go(page, size) {
      Object.assign(this, { page, size, selected: [] });
      this.load();
    },

    get pageSelected() {
      return this.items.length > 0 && this.items.every((log) => this.selected.includes(log.id));
    },

    async remove(ids) {
      if (!await confirmDialog({ title: ids.length > 1 ? "删除所选日志" : "删除日志", text: `删除 ${ids.length} 条日志后无法恢复。`, ok: "删除" })) return;
      try {
        await api("/api/logs/delete", { method: "POST", body: { ids } });
        this.selected = this.selected.filter((id) => !ids.includes(id));
        if (ids.includes(this.detail?.id)) this.detail = null;
        await this.load();
      } catch (error) {
        toast(error.message);
      }
    },

    preview(log, index) {
      lightbox(this.urls(log).map((src) => ({ src })), index);
    },

    get scalars() {
      return Object.entries(this.detail.detail).filter(([key, value]) => !["urls", "events"].includes(key) && typeof value !== "object");
    },

    get json() {
      return JSON.stringify(this.detail.detail, null, 2);
    },

    format: (value) => typeof value === "object" ? JSON.stringify(value) : String(value),
  };
});

/* ---------- 页面：settings ---------- */
/** 左侧分组：保存时只提交有改动的分组字段，服务端按字段合并。 */
const SETTING_TABS = [
  { key: "global", label: "全局设置", fields: ["image_model_name", "default_upstream_model_name", "default_thinking_effort", "image_codex_model", "image_codex_image_model", "global_system_prompt"] },
  { key: "account", label: "账号维护", fields: ["refresh_account_interval_minute", "auto_remove_invalid_accounts"] },
  { key: "image", label: "图片生成", fields: ["base_url", "image_retention_days", "image_poll_timeout_secs", "image_poll_initial_wait_secs", "image_poll_interval_secs", "image_account_concurrency", "image_account_retries", "remove_conversation_after_result"] },
  { key: "storage", label: "图片存储", fields: ["image_storage"] },
  { key: "proxy", label: "网络代理", fields: ["proxy"] },
  { key: "clearance", label: "FlareSolverr", fields: ["proxy_runtime"] },
  // 只读分组：这些开关只认环境变量（其次 config.yaml），页面上只展示，不参与保存。
  { key: "environment", label: "环境变量", fields: [] },
];

Alpine.data("settings", () => ({
  tabs: SETTING_TABS,
  tab: "global",
  config: null,
  environment: [],
  envDraft: {},
  envSaved: {},
  saved: null,
  busy: "",
  targetUrl: "https://chatgpt.com",
  results: {},
  onOff: [[true, "开启"], [false, "关闭"]],
  thinking: [["auto", "自动"], ["standard", "标准"], ["extended", "扩展"], ["max", "最大"]],
  storageModes: [["local", "仅本机"], ["webdav", "仅 WebDAV"], ["both", "本机和 WebDAV"]],
  egressModes: [["direct", "直连"], ["single_proxy", "单代理 / WARP"]],
  clearanceModes: [["none", "不启用"], ["manual", "手动 Cookie"], ["flaresolverr", "FlareSolverr"]],
  imageNumbers: [
    { key: "image_retention_days", label: "图片保留时间", desc: "超过该天数的生成图片会被自动清理。", unit: "天", env: "IMAGE_RETENTION_DAYS" },
    { key: "image_poll_timeout_secs", label: "图片轮询超时", desc: "等待单次图片生成结果的最长时间。", unit: "秒", env: "IMAGE_POLL_TIMEOUT_SECS" },
    { key: "image_poll_initial_wait_secs", label: "首次等待", desc: "提交后先等待多久再开始轮询上游图片。", unit: "秒", env: "IMAGE_POLL_INITIAL_WAIT_SECS" },
    { key: "image_poll_interval_secs", label: "轮询间隔", desc: "出图后每隔多久向上游查询一次结果。", unit: "秒", env: "IMAGE_POLL_INTERVAL_SECS" },
    { key: "image_account_concurrency", label: "单账号图片并发", desc: "同一账号同时进行的图片任务数量上限。", unit: "个", env: "IMAGE_ACCOUNT_CONCURRENCY" },
    { key: "image_account_retries", label: "失败换号重试", desc: "生图失败（内容违规除外）时更换账号重试的次数，0 为不重试。", unit: "次", env: "IMAGE_ACCOUNT_RETRIES" },
  ],
  clearanceNumbers: [
    { key: "timeout_sec", label: "获取超时", desc: "单次获取通行凭证允许等待的最长时间。" },
    { key: "refresh_interval", label: "刷新间隔", desc: "通行凭证自动重新获取的间隔。" },
  ],

  init() {
    this.load();
  },

  async load() {
    try {
      const { config, environment } = await api("/api/settings");
      this.config = config;
      this.environment = Array.isArray(environment) ? environment : [];
      this.resetEnv();
      this.saved = JSON.parse(JSON.stringify(config));
      this.results = {};
    } catch (error) {
      toast(error.message);
    }
  },

  async run(name, task) {
    this.busy = name;
    try {
      await task();
    } catch (error) {
      toast(error.message);
    } finally {
      this.busy = "";
    }
  },

  /** 环境变量面板里能就地改的项（有 key 的），草稿按 config 字段名存。 */
  resetEnv() {
    const draft = {};
    this.environment.forEach((item) => {
      if (!item.key) return;
      draft[item.key] = item.kind === "toggle" ? item.value === "开启" : Number(item.value);
    });
    this.envDraft = draft;
    this.envSaved = JSON.parse(JSON.stringify(draft));
  },

  get envEditable() {
    return this.environment.filter((item) => item.key);
  },

  get envReadonly() {
    return this.environment.filter((item) => !item.key);
  },

  get envDirty() {
    return Object.keys(this.envDraft).some((key) => JSON.stringify(this.envDraft[key]) !== JSON.stringify(this.envSaved[key]));
  },

  /** 面板保存：只提交改过的项。服务端改的是运行值，环境变量仍然优先，重启后覆盖回来。 */
  async saveEnvironment() {
    const keys = Object.keys(this.envDraft).filter((key) => JSON.stringify(this.envDraft[key]) !== JSON.stringify(this.envSaved[key]));
    if (!keys.length) return;
    await api("/api/settings", { method: "POST", body: Object.fromEntries(keys.map((key) => [key, this.envDraft[key]]) ) });
    await this.load();
    toast("已保存，本次运行生效；重启后仍以环境变量为准");
  },

  isDirty(tab) {
    return SETTING_TABS.find((item) => item.key === tab).fields.some((key) => JSON.stringify(this.config[key]) !== JSON.stringify(this.saved[key]));
  },

  get dirty() {
    return SETTING_TABS.some((item) => this.isDirty(item.key));
  },

  undo() {
    this.config = JSON.parse(JSON.stringify(this.saved));
    this.results = {};
  },

  async save() {
    const fields = SETTING_TABS.filter((item) => this.isDirty(item.key)).flatMap((item) => item.fields);
    if (!fields.length) return;
    const { config } = await api("/api/settings", { method: "POST", body: Object.fromEntries(fields.map((key) => [key, this.config[key]])) });
    fields.forEach((key) => {
      this.config[key] = config[key];
      this.saved[key] = JSON.parse(JSON.stringify(config[key]));
    });
  },

  testProxy() {
    this.run("test-proxy", async () => {
      const { result } = await api("/api/proxy/test", { method: "POST", body: { url: this.config.proxy } });
      this.results.proxy = { ok: result.ok, text: result.ok ? `连接正常：HTTP ${result.status}，${result.latency_ms} ms` : `连接失败：${result.error}` };
    });
  },

  testStorage() {
    this.run("test-storage", async () => {
      await this.save();
      const { result } = await api("/api/image-storage/test", { method: "POST", body: {} });
      this.results.storage = { ok: result.ok, text: result.ok ? `连接可用：HTTP ${result.status}` : `连接失败：${result.error ?? `HTTP ${result.status}`}` };
    });
  },

  syncStorage() {
    this.run("sync", async () => {
      await this.save();
      const { result } = await api("/api/image-storage/sync", { method: "POST", body: {} });
      this.results.storage = { ok: !result.failed, text: `同步完成：上传 ${result.uploaded}，跳过 ${result.skipped}，失败 ${result.failed}` };
    });
  },

  testRuntimeProxy() {
    this.run("test-runtime", async () => {
      await this.save();
      const { result } = await api("/api/proxy/test", { method: "POST", body: { url: "" } });
      this.results.runtime = { ok: result.ok, text: result.ok ? `代理可用：HTTP ${result.status}，${result.latency_ms} ms，来源 ${result.proxy_source}` : `代理不可用：${result.error}（${result.latency_ms} ms）` };
    });
  },

  testClearance() {
    this.run("test-clearance", async () => {
      await this.save();
      const { result } = await api("/api/proxy/clearance/test", { method: "POST", body: { target_url: this.targetUrl } });
      this.results.clearance = { ok: result.ok, text: result.ok ? `获取成功：${result.has_cookies ? "已取得 Cookie" : "未取得 Cookie"}，${result.latency_ms} ms` : `获取失败：${result.error ?? result.status}（${result.latency_ms} ms）` };
    });
  },
}));

/* ---------- 页面：docs ---------- */
const docs = [
  {
    title: "模型列表", method: "GET", path: "/v1/models",
    input: [["Authorization", "header", "Bearer <auth-key>。"]],
    output: [["data", "array", "模型列表，包含 id、object、created、owned_by，生图模型额外带 type 为 image。"]],
    example: (base, key) => `curl ${base}/v1/models \\
  -H "Authorization: Bearer ${key}"`,
  },
  {
    title: "聊天补全", method: "POST", path: "/v1/chat/completions",
    input: [["model", "string", "模型名，例如 gpt-6-mini，也可用于图片兼容场景。"], ["messages", "array", "OpenAI 兼容消息数组。"], ["stream", "boolean", "可选，是否流式返回。"], ["n", "number", "可选，图片兼容场景会解析为生成数量。"]],
    output: [["id", "string", "响应 ID。"], ["choices", "array", "OpenAI 兼容 choices。"], ["usage", "object", "可选，token 使用信息。"]],
    example: (base, key) => `curl ${base}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${key}" \\
  -d '{"model":"gpt-6-mini","messages":[{"role":"user","content":"你好"}]}'`,
  },
  {
    title: "Responses", method: "POST", path: "/v1/responses",
    input: [["model", "string", "模型名。"], ["input", "string | array | object", "用户输入，图片生成会从中解析提示词。"], ["tools", "array", "可选，传入 web_search 可开启联网搜索。"], ["stream", "boolean", "可选，是否流式返回。"]],
    output: [["id", "string", "响应 ID。"], ["output", "array", "Responses 兼容输出。"], ["status", "string", "响应状态。"]],
    example: (base, key) => `curl ${base}/v1/responses \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${key}" \\
  -d '{"model":"gpt-6-mini","input":"搜索 ChatGPT 最新动态","tools":[{"type":"web_search"}]}'`,
  },
  {
    title: "图片生成", method: "POST", path: "/v1/images/generations",
    input: [["prompt", "string", "图片生成提示词。"], ["model", "string", "可选，默认为生图模型。"], ["n", "number", "可选，生成数量，当前限制 1-4。"], ["size", "string", "可选，图片尺寸。"], ["quality", "string", "可选，默认 auto。"], ["response_format", "string", "可选，默认 b64_json。"]],
    output: [["data", "array", "图片结果列表。"], ["data[].b64_json", "string", "base64 图片内容。"], ["data[].url", "string", "部分配置下返回图片 URL。"]],
    example: (base, key) => `curl ${base}/v1/images/generations \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer ${key}" \\
  -d '{"model":"gpt-image-2.6","prompt":"一张极简产品海报","n":1}'`,
  },
  {
    title: "图片编辑", method: "POST", path: "/v1/images/edits",
    input: [["image", "file | file[] | URL", "参考图，支持 multipart 上传，也支持 JSON 图片链接。"], ["prompt", "string", "编辑提示词。"], ["model", "string", "可选，默认为生图模型。"], ["n", "number", "可选，生成数量，当前限制 1-4。"], ["size", "string", "可选，图片尺寸。"], ["quality", "string", "可选，默认 auto。"]],
    output: [["data", "array", "编辑后的图片结果列表。"], ["data[].b64_json", "string", "base64 图片内容。"], ["data[].url", "string", "部分配置下返回图片 URL。"]],
    example: (base, key) => `curl ${base}/v1/images/edits \\
  -H "Authorization: Bearer ${key}" \\
  -F "model=gpt-image-2.6" \\
  -F "prompt=改成赛博朋克夜景" \\
  -F "image=@./input.png"`,
  },
  {
    title: "语音合成", method: "POST", path: "/v1/audio/speech",
    input: [["input", "string", "要合成的文本，必填。"], ["voice", "string", "可选，官网音色 juniper/maple/cove/breeze/orbit/glimmer/ember/fathom/vale，也兼容 alloy/ash/coral 等 OpenAI 音色名。"], ["response_format", "string", "可选，音频格式，默认 mp3。"], ["model", "string", "可选，仅回显用途。"]],
    output: [["binary", "audio", "音频二进制内容，Content-Type 形如 audio/mpeg。"], ["error", "object", "失败时返回 { detail: { error } }。"]],
    example: (base, key) => `curl ${base}/v1/audio/speech \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"gpt-tts","input":"你好，这是一段语音合成的测试。","voice":"alloy"}' \\
  --output speech.mp3`,
  },
  {
    title: "语音转写", method: "POST", path: "/v1/audio/transcriptions",
    input: [["file", "file", "音频文件，必填，multipart 上传。"], ["response_format", "string", "可选，传 text 时返回纯文本。"], ["model", "string", "可选，仅回显用途。"]],
    output: [["text", "string", "转写出的文本内容。"]],
    example: (base, key) => `curl ${base}/v1/audio/transcriptions \\
  -H "Authorization: Bearer ${key}" \\
  -F "file=@speech.mp3" \\
  -F "model=gpt-transcribe"`,
  },
  {
    title: "任务状态查询", method: "GET", path: "/api/tasks?type={type}&ids={taskId1,taskId2}",
    input: [["type", "string", "可选，逗号分隔任务类型：image_generation、image_edit。"], ["ids", "string", "可选，逗号分隔数据库任务 ID；不传则返回当前用户任务。"]],
    output: [["items", "array", "任务列表，每个任务的 results 是关系化产物列表。"], ["missing_ids", "string[]", "查询指定 ids 时，返回未找到的任务 ID。"], ["items[].results[].url", "string", "图片或文件下载地址。"]],
    example: (base, key) => `curl "${base}/api/tasks?type=image_generation&ids=<task_id>" \\
  -H "Authorization: Bearer ${key}"`,
  },
];

Alpine.data("docs", () => ({
  docs,
  base: location.origin,
  key: session.get().key,
  models: [],
  guides: [["overview", "接入说明"], ["authentication", "身份认证"], ["models", "可用模型"]],
  active: "overview",

  init() {
    api("/v1/models").then((result) => this.models = result.data.map((model) => model.id)).catch((error) => toast(error.message));
  },

  jump(id) {
    this.active = id;
    document.getElementById(id).scrollIntoView({ behavior: "smooth" });
  },
}));

/* ---------- 路由与全局状态 ---------- */
const ADMIN = "admin";

/** 路由表：page 对应 index.html 中的 <template id="page-<page>"> 与同名 Alpine 组件，role 为可访问角色，bare 表示不显示侧栏。 */
const routes = {
  "/login": { page: "login", bare: true },
  "/overview": { page: "overview", role: ADMIN },
  "/chat": { page: "chat" },
  "/accounts": { page: "accounts", role: ADMIN },
  "/keys": { page: "keys", role: ADMIN },
  "/gallery": { page: "gallery", role: ADMIN },
  "/logs": { page: "logs", role: ADMIN },
  "/settings": { page: "settings", role: ADMIN },
  "/docs": { page: "docs", role: ADMIN },
};

const adminNav = [
  { group: "创作" },
  { path: "/chat", label: "创作台", icon: "message-circle" },
  { group: "管理" },
  { path: "/overview", label: "概览", icon: "layout-dashboard" },
  { path: "/accounts", label: "号池", icon: "users-round" },
  { path: "/keys", label: "密钥", icon: "key-round" },
  { path: "/gallery", label: "图库", icon: "images" },
  { path: "/logs", label: "日志", icon: "scroll-text" },
  { path: "/settings", label: "设置", icon: "settings-2" },
  { group: "文档" },
  { path: "/docs", label: "API", icon: "book-open" },
];

const homeOf = (role) => role === ADMIN ? "/overview" : "/chat";

function parseChangelog(content) {
  return content.split(/^## /m).slice(1).map((block) => {
    const [title, ...lines] = block.split("\n");
    const [version, date = ""] = title.split(" - ");
    const items = lines.flatMap((line) => {
      const match = line.match(/^\+ \[(.+?)\] (.+)$/);
      return match ? [{ type: match[1], content: match[2] }] : [];
    });
    return { version, date, items };
  }).filter((release) => release.items.length);
}

Alpine.store("app", {
  session: session.get(),
  path: "",
  bare: true,
  navOpen: false,
  theme: document.documentElement.dataset.theme || "light",
  version: "",
  latest: "",
  releases: [],
  releasesOpen: false,
  checking: false,
  get admin() {
    return this.session?.role === ADMIN;
  },
  /** 深浅色只影响本机：写进 localStorage，下次打开按上次的选择直接渲染。 */
  toggleTheme() {
    this.theme = this.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = this.theme;
    try {
      localStorage.setItem("chatgpt2api_theme", this.theme);
    } catch (error) {}
  },
  get nav() {
    return !this.bare && this.admin;
  },
  get navItems() {
    return adminNav;
  },
  get hasUpdate() {
    const [latest, current] = [this.latest, this.version].map((value) => value.split(".").map(Number));
    const index = latest.findIndex((value, position) => value !== current[position]);
    return Boolean(this.latest) && index >= 0 && latest[index] > current[index];
  },
  async openReleases() {
    this.releasesOpen = true;
    this.checking = true;
    const base = "https://raw.githubusercontent.com/basketikun/chatgpt2api/main";
    const [version, changelog] = await Promise.all([fetch(`${base}/VERSION`).then((r) => r.text()), fetch(`${base}/CHANGELOG.md`).then((r) => r.text())]).finally(() => this.checking = false);
    this.latest = version.split("\n")[0];
    this.releases = parseChangelog(changelog);
  },
  logout() {
    // 换账号前把本机缓存清掉，避免下一个登录的人看到上一个人的记录
    cacheStore.clear();
    localImages.forEach((src) => URL.revokeObjectURL(src));
    localImages.clear();
    session.clear();
    this.session = null;
    navigate("/login");
  },
});

Alpine.store("toast", { items: [] });

/** 错误详情弹窗：卡片里显示不下的长错误，点"查看完整错误"在这里完整展示。 */
Alpine.store("detail", { open: false, title: "", text: "" });

Alpine.store("confirm", {
  open: false,
  title: "",
  text: "",
  ok: "",
  danger: true,
  resolve: null,
  done(result) {
    this.open = false;
    this.resolve(result);
  },
});

Alpine.store("lightbox", { open: false, images: [], index: 0, zoom: false });

/**
 * 图片查看器：双击（手机双击、桌面双击）在手指/鼠标点击的位置放大，再双击还原；
 * 双指可自由缩放并平移；放大后单指拖动；原尺寸下左右滑动切换；点空白或关闭按钮退出。
 * 工具栏不再放缩放按钮、也不再显示百分比数字。
 */
Alpine.data("lightboxZoom", () => ({
  scale: 1,
  tx: 0,
  ty: 0,
  points: new Map(),
  pinch: null,
  drag: null,
  swipe: null,
  lastTap: 0,
  suppressDbl: 0,
  moved: false,

  init() {
    this.$watch("$store.lightbox.index", () => this.reset());
    this.$watch("$store.lightbox.open", () => this.reset());
    this.reset();
  },

  frame() {
    return this.$el.querySelector("img");
  },

  point(event) {
    const rect = this.$el.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  },

  render() {
    const image = this.frame();
    if (!image) return;
    image.style.transform = this.scale === 1 ? "" : `translate3d(${this.tx}px, ${this.ty}px, 0) scale(${this.scale})`;
    image.style.cursor = this.scale > 1 ? (this.drag ? "grabbing" : "grab") : "pointer";
  },

  reset() {
    this.scale = 1;
    this.tx = 0;
    this.ty = 0;
    this.drag = null;
    this.swipe = null;
    this.pinch = null;
    this.points.clear();
    this.moved = false;
    this.lastTap = 0;
    this.suppressDbl = 0;
    this.render();
  },

  /** 放大后允许平移的边界：图片超出视口那部分的一半。 */
  clamp() {
    const image = this.frame();
    if (!image) return;
    const limitX = Math.max(0, (image.offsetWidth * this.scale - this.$el.clientWidth) / 2);
    const limitY = Math.max(0, (image.offsetHeight * this.scale - this.$el.clientHeight) / 2);
    this.tx = Math.min(limitX, Math.max(-limitX, this.tx));
    this.ty = Math.min(limitY, Math.max(-limitY, this.ty));
  },

  setScale(next, cx, cy) {
    const previous = this.scale;
    this.scale = Math.min(6, Math.max(1, next));
    if (this.scale === 1) {
      this.tx = 0;
      this.ty = 0;
    } else {
      // transform-origin 是图片中心，以点击点为焦点缩放：点哪里就放大哪里
      const focusX = (cx ?? this.$el.clientWidth / 2) - this.$el.clientWidth / 2;
      const focusY = (cy ?? this.$el.clientHeight / 2) - this.$el.clientHeight / 2;
      const ratio = this.scale / previous;
      this.tx = focusX - (focusX - this.tx) * ratio;
      this.ty = focusY - (focusY - this.ty) * ratio;
      this.clamp();
    }
    this.render();
  },

  toggle(cx, cy) {
    this.setScale(this.scale > 1.01 ? 1 : 2.5, cx, cy);
  },

  onWheel(event) {
    if (!this.$store.lightbox.open) return;
    event.preventDefault();
    const point = this.point(event);
    this.setScale(this.scale * (event.deltaY < 0 ? 1.18 : 1 / 1.18), point.x, point.y);
  },

  onDown(event) {
    if (event.target.closest("button, a, .lightbox-bar")) return;
    if (!this.frame()) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const point = this.point(event);
    this.points.set(event.pointerId, point);
    if (this.points.size === 2) {
      const [first, second] = [...this.points.values()];
      this.pinch = {
        distance: Math.hypot(first.x - second.x, first.y - second.y) || 1,
        scale: this.scale,
        mid: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 },
        tx: this.tx,
        ty: this.ty,
      };
      this.drag = null;
      this.swipe = null;
      // 双指期间不算点击，抬起后补发的单击不能再触发双击判定
      this.moved = true;
      this.lastTap = 0;
      return;
    }
    if (this.points.size > 2) return;
    this.moved = false;
    // 单指：放大时平移；原尺寸时只记录起点，用来判断左右滑动切换
    this.drag = this.scale > 1 ? { x: point.x, y: point.y, tx: this.tx, ty: this.ty } : null;
    this.swipe = this.scale <= 1 ? { x: point.x, y: point.y, moved: false } : null;
    this.render();
  },

  onMove(event) {
    if (!this.points.has(event.pointerId)) return;
    const point = this.point(event);
    this.points.set(event.pointerId, point);
    if (this.pinch && this.points.size === 2) {
      const [first, second] = [...this.points.values()];
      const distance = Math.hypot(first.x - second.x, first.y - second.y) || 1;
      const mid = { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
      this.setScale(this.pinch.scale * (distance / this.pinch.distance), this.pinch.mid.x, this.pinch.mid.y);
      // 双指在放大状态下也能一起拖，手不用先松开再换单指
      if (this.scale > 1) {
        this.tx = this.pinch.tx + (mid.x - this.pinch.mid.x);
        this.ty = this.pinch.ty + (mid.y - this.pinch.mid.y);
        this.clamp();
        this.render();
      }
      event.preventDefault();
      return;
    }
    if (this.drag) {
      const dx = point.x - this.drag.x;
      const dy = point.y - this.drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 6) this.moved = true;
      this.tx = this.drag.tx + dx;
      this.ty = this.drag.ty + dy;
      this.clamp();
      this.render();
      event.preventDefault();
      return;
    }
    if (this.swipe) {
      const dx = point.x - this.swipe.x;
      const dy = point.y - this.swipe.y;
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) {
        this.swipe.moved = true;
        this.moved = true;
        event.preventDefault();
      }
    }
  },

  onUp(event) {
    if (!this.points.has(event.pointerId)) return;
    const point = this.point(event);
    this.points.delete(event.pointerId);
    if (this.points.size < 2) this.pinch = null;
    const swipe = this.swipe;
    const moved = this.moved;
    this.drag = null;
    this.swipe = null;
    this.moved = false;

    // 原尺寸下横向滑动 → 上一张 / 下一张
    if (swipe && swipe.moved && this.scale <= 1) {
      const dx = point.x - swipe.x;
      const dy = point.y - swipe.y;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) {
        this.slide(dx < 0 ? 1 : -1);
        return;
      }
    }

    // 单击不做事：放大后点一下不会复位，关闭只认空白/关闭按钮，避免误触
    if (moved || event.pointerType !== "touch") return;
    const now = Date.now();
    if (this.lastTap && now - this.lastTap < 320) {
      this.lastTap = 0;
      // 触屏双击已经处理过，浏览器随后补发的 dblclick 不能再切一次，否则会"放大又缩回"
      this.suppressDbl = now + 800;
      this.toggle(point.x, point.y);
      return;
    }
    this.lastTap = now;
  },

  /** 切换到上一张/下一张，越界不动。 */
  slide(step) {
    const store = this.$store.lightbox;
    const next = store.index + step;
    if (next < 0 || next >= store.images.length) return;
    store.index = next;
    this.reset();
  },

  onDouble(event) {
    if (event.target.closest("button, a, .lightbox-bar")) return;
    if (Date.now() < this.suppressDbl) return;
    const point = this.point(event);
    this.toggle(point.x, point.y);
  },
}));

Alpine.magic("time", () => fmtTime);
Alpine.magic("short", () => fmtShort);
Alpine.magic("num", () => fmtNumber);
Alpine.magic("bytes", () => fmtBytes);
Alpine.magic("duration", () => fmtDuration);
Alpine.magic("md", () => markdown);
Alpine.magic("copy", (el) => (text) => copyText(text, el));
Alpine.magic("go", () => navigate);
Alpine.magic("toast", () => toast);

/** 切换页面：校验登录与角色后加载页面模板和脚本，渲染进主内容区。 */
function navigate(target, replace = false) {
  const app = Alpine.store("app");
  app.session = session.get();
  let path = target;
  const route = routes[path];
  if (!app.session) path = "/login";
  else if (!route || path === "/login" || (route.role && route.role !== app.session.role)) path = homeOf(app.session.role);
  history[replace || path !== target ? "replaceState" : "pushState"](null, "", path);
  app.path = path;
  const { page, bare = false } = routes[path];
  app.bare = bare;
  document.getElementById("view").innerHTML = document.getElementById(`page-${page}`).innerHTML;
  document.getElementById("view").scrollTop = 0;
}

document.addEventListener("click", (event) => {
  const link = event.target.closest("a[href^='/']");
  if (!link || link.target || link.hasAttribute("download") || event.metaKey || event.ctrlKey) return;
  event.preventDefault();
  navigate(link.getAttribute("href"));
});

addEventListener("popstate", () => location.pathname !== Alpine.store("app").path && navigate(location.pathname, true));

window.Alpine = Alpine;
Alpine.start();
fetch("/version").then((response) => response.json()).then((data) => Alpine.store("app").version = data.version);
navigate(location.pathname, true);

