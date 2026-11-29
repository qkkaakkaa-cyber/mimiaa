const { createHash } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

const ORIGIN = "https://channels.weixin.qq.com";
const CREATE_PATH = "/platform/post/create";
const isLoginPage = (url) => URL.canParse(url) && new URL(url).origin === ORIGIN &&
  ["/login.html", "/platform/login"].includes(new URL(url).pathname);

// Runs in the official page, including the content editor's micro-frontend.
function channelsPage(origin, createPath, operation, options) {
  if (location.origin !== origin) return null;
  const roots = [document];
  for (const root of roots) {
    for (const node of root.querySelectorAll("*")) {
      if (node.shadowRoot) roots.push(node.shadowRoot);
      if (node.tagName === "IFRAME" && node.contentDocument)
        roots.push(node.contentDocument);
    }
  }
  const all = (selector) => roots.flatMap((root) => [...root.querySelectorAll(selector)]);
  const visible = (node) =>
    node.getClientRects().length && node.checkVisibility({ visibilityProperty: true });
  const text = (node) => node?.innerText?.replace(/\u200b/g, "").trim() || "";
  const accountNode = document.querySelector(".account-info .name");
  const avatar = accountNode?.parentElement.querySelector("img")?.getAttribute("src");
  const account = accountNode && visible(accountNode) && text(accountNode)
    ? { name: text(accountNode), avatar: avatar || "" }
    : null;
  const verified = options.target && account?.name === options.target.name &&
    account.avatar === options.target.avatar;
  const createPage = location.pathname.replace(/\/$/, "") === createPath &&
    !location.search && !location.hash;
  const verification = /安全[验驗][证證]|人[机機][验驗][证證]|操作[频頻]繁|[账帳]号异常|[访訪][问問]受限/;
  const blocked = all("[role=dialog], [aria-modal=true], .changeAccount-dialog, .ant-modal").some(visible) ||
    all("h1, h2").some((node) => visible(node) && verification.test(text(node))) ||
    all("iframe[src]").some((node) => visible(node) && /captcha|verify|turing/i.test(node.src));
  const preview = all(".post-media-preview-wrap").find(visible);
  const uploaded = !!preview?.querySelector(".post-media-wrap .video-wrap");
  const editors = all(".post-desc-box .input-editor[contenteditable], .post-desc-box .ql-editor[contenteditable]")
    .filter((node) => node.isContentEditable && visible(node));
  const editor = editors.length === 1 ? editors[0] : null;
  const candidates = all(".post-upload-wrap input[type=file][accept]").filter((input) =>
    /(?:^|,)\s*video\//i.test(input.accept) && !input.disabled && !input.files.length &&
    visible(input.closest(".post-upload-wrap")),
  );
  const input = candidates.length === 1 ? candidates[0] : null;
  const saveButton = all(".form-btns button").find((button) =>
    visible(button) && !button.disabled && button.getAttribute("aria-disabled") !== "true" &&
    /^(保存草稿|儲存草稿|存為草稿)$/.test(text(button)),
  );
  const messages = operation === "save" || operation === "receipt"
    ? all("span, div, p, [role=alert], [role=status]").filter((node) => !node.children.length && visible(node))
      .map(text).filter(Boolean)
    : [];
  const saved = messages.some((value) => /^(已保存|已儲存|草稿已保存|草稿已儲存)$/.test(value));
  const uploadError = !!preview?.querySelector(".status-msg.error");
  const draftError = messages.some((value) => /保存草稿失败|儲存草稿失敗/.test(value));

  if (operation === "status" || operation === "receipt") {
    return {
      account, blocked, createPage, uploaded, uploadError, saved, draftError,
      ready: !!(input && editor && !preview && !text(editor)),
      description: text(editor),
    };
  }
  if (!verified || !createPage || blocked) return null;
  if (operation === "file")
    return editor && !preview && !text(editor) ? input : null;
  if (operation === "describe" && uploaded && editor && !text(editor)) {
    editor.focus();
    const clipboard = new DataTransfer();
    clipboard.setData("text/plain", options.title);
    editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }));
    return true;
  }
  if (operation === "save" && uploaded && saveButton && !saved && text(editor) === options.title) {
    saveButton.click();
    return true;
  }
  return null;
}

const expression = (operation, options = {}) =>
  `(${channelsPage})(${JSON.stringify(ORIGIN)}, ${JSON.stringify(CREATE_PATH)}, ${JSON.stringify(operation)}, ${JSON.stringify(options)})`;

function matchesTarget(page, target) {
  return page?.account?.name === target.name && page.account.avatar === target.avatar;
}

class WeChatChannelsPage {
  constructor({ BrowserWindow, session }) {
    this.BrowserWindow = BrowserWindow;
    this.session = session;
  }

  open(owner, show = true) {
    const id = createHash("sha256").update(owner).digest("hex");
    const partition = this.session.fromPartition("persist:wechat-channels-" + id);
    partition.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
    partition.setPermissionCheckHandler(() => false);
    const window = new this.BrowserWindow({
      width: 1160,
      height: 850,
      show,
      webPreferences: {
        session: partition,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    const contents = window.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    for (const event of ["will-navigate", "will-redirect"]) {
      contents.on(event, (navigation) => {
        if (navigation.isMainFrame !== false &&
            (!URL.canParse(navigation.url) || new URL(navigation.url).origin !== ORIGIN))
          navigation.preventDefault();
      });
    }
    return window;
  }

  async load(window, pathname = CREATE_PATH) {
    try {
      await window.loadURL(ORIGIN + pathname);
    } catch (error) {
      if (error.code === "ERR_ABORTED") {
        // WeChat replaces the initial document with its sign-in page.
        const deadline = Date.now() + 10000;
        while (!window.isDestroyed() && Date.now() < deadline) {
          const contents = window.webContents;
          if (isLoginPage(contents.getURL()) && !contents.isLoadingMainFrame()) return;
          await delay(150);
        }
      }
      throw new Error("无法打开微信视频号助手，请检查网络或在助手中重新登录。", { cause: error });
    }
  }

  async readAccount(window) {
    const page = await window.webContents.executeJavaScript(expression("status"));
    if (!page?.account || page.blocked)
      throw new Error("请先用微信扫码登录，并在视频号助手中选定要上传的账号。");
    return page.account;
  }

  async waitFor(contents, operation, check, timeout, error) {
    const deadline = Date.now() + timeout;
    do {
      const page = await contents.executeJavaScript(expression(operation));
      if (page && check(page)) return page;
      await delay(220);
    } while (Date.now() < deadline);
    throw new Error(error);
  }

  async upload({ owner, target, title, videoPath, onTransfer }) {
    const window = this.open(owner, false);
    const contents = window.webContents;
    const description = title.replace(/\r\n?/g, "\n").trim();
    let transferred = false;
    try {
      await this.load(window);
      const requireAccount = (page) => {
        if (page.blocked || (page.account && !matchesTarget(page, target)) ||
            (!page.createPage && !page.account)) {
          throw new Error("请打开视频号助手，检查登录、账号或微信验证。");
        }
        return matchesTarget(page, target) && page.createPage;
      };
      await this.waitFor(contents, "status",
        (page) => requireAccount(page) && page.ready, 25000,
        "微信视频号上传表单未就绪，请打开助手检查后重试。");

      const debuggerSession = contents.debugger;
      debuggerSession.attach("1.3");
      try {
        const { result } = await debuggerSession.sendCommand("Runtime.evaluate", {
          expression: expression("file", { target }), objectGroup: "channels-upload",
        });
        if (!result.objectId) throw new Error("无法核对空白的视频上传控件。");
        onTransfer();
        transferred = true;
        await debuggerSession.sendCommand("DOM.setFileInputFiles", {
          objectId: result.objectId, files: [videoPath],
        });
      } finally {
        if (debuggerSession.isAttached()) debuggerSession.detach();
      }
      await this.waitFor(contents, "status", (page) => {
        if (!requireAccount(page)) return false;
        if (page.uploadError) throw new Error("视频号助手显示上传失败。");
        return page.uploaded;
      }, 12 * 60 * 1000, "未收到微信视频号的上传完成状态。");

      const details = { target, title: description };
      if (!await contents.executeJavaScript(expression("describe", details)))
        throw new Error("视频已上传，请在视频号助手核对描述并保存。");
      await delay(220);
      await this.waitFor(contents, "status",
        (page) => requireAccount(page) && page.description === description, 5000,
        "视频已上传，未能核对视频描述。");
      if (!await contents.executeJavaScript(expression("save", details)))
        throw new Error("视频已上传，请在视频号助手保存草稿。");
      await this.waitFor(contents, "receipt", (page) => {
        if (!requireAccount(page)) return false;
        if (page.draftError) throw new Error("视频号助手显示保存草稿失败。");
        return page.saved;
      }, 25000, "未收到微信视频号的草稿保存回执。");
      window.destroy();
    } catch (error) {
      if (!window.isDestroyed()) {
        if (transferred) window.show();
        else window.destroy();
      }
      throw error;
    }
  }
}

module.exports = { WeChatChannelsPage };
