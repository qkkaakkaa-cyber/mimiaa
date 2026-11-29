const { setTimeout: delay } = require("node:timers/promises");
const desktopTarget = "desktop-wechat";
const thaiNewsTopic = "#泰国中文社";
const clean = (text) => String(text || "").normalize("NFKC").replace(/\s+/gu, "");
const center = ({ x, y, w, h }) => ({ x: x + w / 2, y: y + h / 2 });
const publishLabel = /^(发表视频|發表視頻|發表影片)(?:[↗↥]|[→>])?$/;
const inputPauseSeconds = 60;
class PublishingInterrupted extends Error {}

function scheduledMinute(now = Date.now()) {
  const time = new Date(Math.ceil((now + 10 * 60_000) / 60_000) * 60_000);
  const parts = new Intl.DateTimeFormat("sv-SE", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit",
    minute: "2-digit", hourCycle: "h23",
  }).formatToParts(time);
  const { year, month, day, hour, minute } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return { time, year, month, day, hour, minute, date: `${year}-${month}-${day}`, value: `${year}-${month}-${day} ${hour}:${minute}` };
}

class WeChatChannelsDesktop {
  constructor({ native, tools, isAvailable, inputIdleSeconds = () => Infinity, wait = delay }) {
    this.native = native;
    this.tools = tools;
    this.control = native.control;
    this.isAvailable = isAvailable;
    this.inputIdleSeconds = inputIdleSeconds;
    this.wait = wait;
  }

  hasPermission() {
    return this.control.isTrusted() && this.control.screenTrusted();
  }

  acceptsTarget(target) {
    return target?.route === desktopTarget;
  }

  async focus(view) {
    this.checkInput();
    this.control.focus({ ...view, windowTitle: view.title });
    await this.until(() => {
      this.checkInput();
      return this.control.frontmostPID() === view.pid;
    }, "微信暂未取得前台焦点，请让微信窗口保持可见。", 2400);
  }

  checkInput() {
    const operation = this.operation;
    if (!operation) return;
    operation.assertActive();
    if (this.inputIdleSeconds() < inputPauseSeconds) throw new PublishingInterrupted();
  }

  async publishingStep(run, view, fileDialog = false) {
    for (;;) {
      try {
        this.checkInput();
        return await run();
      } catch (error) {
        if (!(error instanceof PublishingInterrupted) &&
            (this.inputIdleSeconds() >= inputPauseSeconds || !/焦点|当前窗口/.test(error.message))) throw error;
      }
      this.operation.onWaiting(true);
      try {
        while (this.inputIdleSeconds() < inputPauseSeconds) {
          this.operation.assertActive();
          await this.wait(500);
        }
      } finally {
        this.operation.onWaiting(false);
      }
      if (view) {
        const same = this.findView(view);
        if (!same) throw new Error("微信发表窗口已关闭或更换，请核对当前作品。");
        if (!fileDialog || this.control.frontmostPID() !== same.pid) {
          try { await this.focus(same); } catch (error) {
            if (!(error instanceof PublishingInterrupted)) throw error;
          }
        }
      }
    }
  }

  assertReady() {
    if (!this.isAvailable()) throw new Error("请解锁电脑并暂停微信自动接待。");
    if (!this.hasPermission())
      throw new Error("请为微响开启辅助功能和屏幕录制，然后重开微响。");
  }

  open() {
    return {
      closed: false,
      isDestroyed() { return this.closed; },
      destroy() { this.closed = true; },
      show: () => this.view && this.focus(this.view),
    };
  }

  async load() {
    this.assertReady();
    this.view = (await this.openComposer()).view;
  }

  async readAccount(window, expected) {
    if (window.isDestroyed()) throw new Error("请先打开桌面微信的发表页。");
    if (typeof expected !== "string" || !expected.trim() || expected.length > 60)
      throw new Error("请输入视频号助手左下角显示的账号名称。");
    const shot = await this.openComposer();
    const target = { name: expected.trim(), route: desktopTarget };
    this.requireAccount(shot, target);
    return target;
  }

  line(shot, pattern, region = () => true) {
    const hits = shot.lines.filter((line) => pattern.test(clean(line.text)) && region(center(line.box)));
    return hits.length === 1 ? hits[0] : null;
  }

  async shot(view) {
    const capture = JSON.parse(await this.control.capture({ windowId: view.windowId, scale: 2 }));
    const frame = capture.window?.frame;
    if (capture.window?.pid !== view.pid || capture.windowId !== view.windowId ||
        !frame || ["x", "y", "w", "h"].some((key) => Math.abs(frame[key] - view.frame[key]) > 3))
      throw new Error("微信窗口已经变化。");
    const { lines } = await this.native.helper.request("ocr-image", { image: capture.image, includeThai: true });
    if (process.env.HUIXIANG_DEBUG_CHANNELS === "1") {
      const headings = lines.map(({ text }) => clean(text)).filter((text) =>
        /助手|添加描述|视频描述|视频管理|发表动态|支持上传|20GB|发表视频|影音號|泰国中文社|定时|发表时间/.test(text),
      );
      console.error("微信窗口识别", { id: view.windowId, title: view.title, textCount: lines.length, headings });
    }
    return { view, lines, width: view.frame.w, height: view.frame.h };
  }

  async until(check, message, timeout = 8000) {
    const deadline = Date.now() + timeout;
    do {
      if (!this.isAvailable()) throw new Error("桌面微信操作已暂停。");
      const result = await check();
      if (result) return result;
      await delay(220);
    } while (Date.now() < deadline);
    throw new Error(message);
  }

  async findWindow(predicate, message, timeout) {
    return this.until(async () => {
      this.checkInput();
      const views = this.tools.views().filter((view) => view.frame.w >= 350 && view.frame.h >= 350);
      for (const view of views) {
        const shot = await this.shot(view).catch(() => null);
        if (shot && predicate(shot)) return shot;
      }
    }, message, timeout);
  }

  findView(view) {
    return this.tools.views().find((item) => item.windowId === view.windowId &&
      item.pid === view.pid && item.title === view.title);
  }

  async current(view, { readOnly = false } = {}) {
    if (!readOnly) this.checkInput();
    const same = this.findView(view);
    if (!same || (!readOnly && this.control.frontmostPID() !== same.pid))
      throw new Error("桌面微信窗口或焦点已变化，请核对当前作品。");
    const shot = await this.shot(same);
    if (this.line(shot, /^(安全验证|请完成验证|扫码登录|访问受限|人机验证)$/))
      throw new Error("微信需要登录或验证，请在桌面微信中处理。");
    return shot;
  }

  controls(view, point, hold = 95) {
    if (!this.isAvailable()) throw new Error("桌面微信操作已暂停。");
    this.checkInput();
    this.control.clickInput({ pid: view.pid, frame: view.frame, windowTitle: view.title, input: point, hold });
  }

  click(shot, line) {
    if (!line) throw new Error("无法核对桌面微信上的操作按钮。");
    this.controls(shot.view, center(line.box));
  }

  key(shot, key) {
    this.checkInput();
    this.control.channelsInput({ pid: shot.view.pid, frame: shot.view.frame, windowTitle: shot.view.title, key });
  }

  async type(shot, text) {
    const characters = Array.from(text);
    for (let index = 0; index < characters.length; index += 12) {
      this.checkInput();
      this.control.typeChunk({ pid: shot.view.pid, frame: shot.view.frame, windowTitle: shot.view.title,
        text: characters.slice(index, index + 12).join("") });
      await delay(45);
    }
  }

  scroll(shot, point, pixels) {
    if (!this.isAvailable()) throw new Error("桌面微信操作已暂停。");
    this.checkInput();
    this.control.channelsScroll({ pid: shot.view.pid, frame: shot.view.frame, windowTitle: shot.view.title, ...point, pixels });
  }

  creator(shot) {
    return shot.lines.some(({ text, box }) => /^(视频号|視頻號)[·・•⋅∙.]?助手$/.test(clean(text)) && box.y < 0.18) ||
      (shot.lines.some(({ text }) => /视频管理.{0,3}发表动态|^视频描述$/.test(clean(text))) &&
        shot.lines.some(({ text }) => /^(添加描述|封面预览|定时发表)$/.test(clean(text))));
  }

  uploadBox(shot) {
    return this.line(shot, /支持上传[\d一二三四五六七八]+小时/, ({ y }) => y > 0.16) ||
      this.line(shot, /(?:不超过)?20GB的视频/, ({ y }) => y > 0.16);
  }

  empty(shot) {
    return this.creator(shot) && this.uploadBox(shot) && this.line(shot, /^添加描述$/);
  }

  requireAccount(shot, target) {
    const names = shot.lines.filter(({ text, box }) => clean(text) === clean(target.name) &&
      box.y > 0.78 && box.x < 0.23);
    if (!this.acceptsTarget(target) || !this.creator(shot) || !names.length)
      throw new Error(`无法在桌面微信核对视频号「${target.name}」。请放大微信的发表窗口并确认账号。`);
  }

  async openComposer() {
    const mainWindow = (view) => view.items.some((item) => item.id === "main_window_main_splitter_view");
    const views = this.tools.views().sort((a, b) => Number(mainWindow(a)) - Number(mainWindow(b)));
    const main = views.find(mainWindow);
    if (process.env.HUIXIANG_DEBUG_CHANNELS === "1") {
      console.error("微信发表候选窗口", views.map(({ windowId, title, frame }) => ({ windowId, title, frame })));
    }
    for (const view of views) {
      if (view.frame.w < 350 || view.frame.h < 350) continue;
      const shot = await (async () => {
        await this.focus(view);
        return this.shot(view);
      })().catch((error) => {
        if (error instanceof PublishingInterrupted) throw error;
        if (process.env.HUIXIANG_DEBUG_CHANNELS === "1") console.error("微信窗口读取失败", view.windowId, error.message);
        return null;
      });
      if (shot && this.empty(shot)) {
        return shot;
      }
      const fromList = shot && this.line(shot, /^视频管理$/, ({ y }) => y < 0.22) &&
        this.line(shot, publishLabel, ({ x, y }) => x > 0.55 && y < 0.53);
      if (fromList) {
        this.click(shot, fromList);
        return this.until(async () => {
          const editor = await this.current(view);
          return this.empty(editor) ? editor : null;
        }, "视频管理没有打开空白的发表页。", 12000);
      }
      if (shot && this.creator(shot) && this.line(shot, /^添加描述$/) &&
          this.line(shot, /^封面预览$/))
        throw new Error("微信发表页中已有作品，请先处理这条作品。");
    }
    if (!main) throw new Error("请打开桌面微信主窗口。");
    const button = (view, pattern) => {
      const matches = view.items.filter((item) => item.frame.w > 0 && item.frame.h > 0 &&
        [item.title, item.label, item.value].some((text) => pattern.test(clean(text))));
      return matches.find((item) => item.role === "AXButton") ||
        matches.find((item) => item.role === "AXStaticText");
    };
    await this.focus(main);
    let current = this.tools.views().find((view) => view.windowId === main.windowId) || main;
    if (!button(current, /^(影音號|影音号|视频号|視頻號)$/)) {
      this.checkInput();
      this.tools.tap(current, button(current, /^(發現|发现)$/), 95);
      await delay(450);
      current = this.tools.views().find((view) => view.windowId === main.windowId) || main;
    }
    const channels = button(current, /^(影音號|影音号|视频号|視頻號)$/);
    if (!channels) throw new Error("微信「发现」未显示影音号，请检查微信主窗口。");
    this.checkInput();
    this.tools.tap(current, channels, 95);
    const feed = await this.findWindow(
      (shot) => this.line(shot, /^(推荐|推薦)$/, ({ y }) => y < 0.13) &&
        this.line(shot, /^直播$/, ({ y }) => y < 0.13),
      "未识别到桌面微信的影音号页面。",
      12000,
    );
    await this.focus(feed.view);
    this.controls(feed.view, { x: (feed.width - 66) / feed.width, y: 30 / feed.height });
    const profile = await this.findWindow(
      (shot) => this.line(shot, /^我的(视频号|視頻號|影音號)$/) &&
        this.line(shot, publishLabel, ({ x }) => x < 0.4),
      "未找到桌面微信影音号中的发表视频。",
      12000,
    );
    await this.focus(profile.view);
    this.click(profile, this.line(profile, publishLabel, ({ x }) => x < 0.4));
    const editor = await this.findWindow((shot) => this.empty(shot), "微信没有打开空白的发表动态表单。", 18000);
    await this.focus(editor.view);
    return editor;
  }

  async pickFile(shot, videoPath, onTransfer) {
    const view = shot.view;
    await this.publishingStep(async () => {
      const editor = await this.current(view);
      this.click(editor, this.uploadBox(editor));
    }, view);
    const step = (name) => {
      const current = this.findView(view);
      if (!current) throw new Error("微信发表窗口已变更。");
      this.control.channelsFile({ pid: current.pid, frame: current.frame, step: name, path: videoPath });
      return true;
    };
    for (const [name, message] of [
      ["navigate", "微信未打开文件选择器。"],
      ["path", "未能写入本机成片路径。"],
    ]) {
      await this.publishingStep(() => this.until(() => {
        this.checkInput();
        try { return step(name); } catch { return false; }
      }, message), view, true);
    }
    await this.publishingStep(async () => {
      await this.until(() => {
        this.checkInput();
        try { return step("verify"); } catch { return false; }
      }, "无法核对微信选中的本机成片。");
      this.checkInput();
      onTransfer();
    }, view, true);
    step("open");
  }

  async findSchedule(view, target) {
    return this.until(async () => {
      const shot = await this.current(view);
      this.requireAccount(shot, target);
      const radio = this.line(shot, /^定时$/, ({ y }) => y > 0.12);
      const joined = this.line(shot, /^不定时定时$/, ({ y }) => y > 0.12);
      if (this.line(shot, /^发表时间$/) && this.line(shot, /^\d{4}-\d{2}-\d{2}\d{2}:\d{2}$/)) return { shot };
      if (this.line(shot, /^定时发表$/) && (radio || joined) &&
          center((radio || joined).box).y < 0.70) return { shot, radio, joined };
      this.scroll(shot, { x: 0.72, y: 0.66 }, -290);
    }, "在桌面微信中找不到定时发表选项。", 12000);
  }

  async selectLocation(view) {
    const { shot, label } = await this.until(async () => {
      const shot = await this.current(view);
      const label = this.line(shot, /^位置$/, ({ x }) => x > 0.35);
      if (label && center(label.box).y < 0.68) return { shot, label };
      this.scroll(shot, { x: 0.72, y: 0.66 }, -240);
    }, "未找到微信的定位栏。");
    const row = center(label.box);
    if (!this.line(shot, /^不显示位置$/, ({ y }) => y > row.y + 30 / shot.height))
      this.controls(shot.view, { x: row.x + 120 / shot.width, y: row.y });
    const { menu, entry } = await this.until(async () => {
      const menu = await this.current(view);
      const first = this.line(menu, /^不显示位置$/, ({ y }) => y > row.y + 30 / menu.height);
      if (!first) return;
      const expectedY = center(first.box).y + 37 / menu.height;
      const next = menu.lines.filter(({ text, box }) => /[\u0e00-\u0e7f]/u.test(text) &&
        box.x >= first.box.x - 12 / menu.width && box.x <= first.box.x + 24 / menu.width &&
        Math.abs(center(box).y - expectedY) <= 17 / menu.height)
        .sort((a, b) => Math.abs(center(a.box).y - expectedY) - Math.abs(center(b.box).y - expectedY))[0];
      if (next) return { menu, entry: next };
    }, "无法核对定位列表的第二项。");
    this.click(menu, entry);
    await this.until(async () => {
      const selected = await this.current(view);
      return selected.lines.some(({ text, box }) => clean(text) === clean(entry.text) &&
        Math.abs(center(box).y - row.y) <= 20 / selected.height);
    }, "微信未回显选择的地点。");
  }

  async dateField(view) {
    return this.until(async () => {
      const shot = await this.current(view);
      const line = this.line(shot, /^\d{4}-\d{2}-\d{2}\d{2}:\d{2}$/);
      return this.line(shot, /^发表时间$/) && line ? { shot, line } : null;
    }, "微信没有显示定时发表时间。");
  }

  async calendar(view, scheduled) {
    let { shot, line } = await this.dateField(view);
    if (!this.line(shot, /^\d{4}年(?:\d{1,2}月)?$/)) {
      this.click(shot, line);
      await delay(250);
      shot = await this.current(view);
    }
    let year = this.line(shot, /^\d{4}年(?:\d{1,2}月)?$/);
    let month = this.line(shot, /^\d{1,2}月$/);
    if (!year) throw new Error("无法核对微信日期选择器。");
    const yearMonth = () => clean(year.text).match(/(\d{4})年(?:(\d{1,2})月)?/);
    const sameMonth = () => yearMonth()?.[1] === scheduled.year &&
      Number(yearMonth()?.[2] || clean(month?.text).replace("月","")) === Number(scheduled.month);
    if (!sameMonth()) {
      const shownMonth = Number(yearMonth()?.[2] || clean(month?.text).replace("月",""));
      const forward = Number(scheduled.year) * 12 + Number(scheduled.month) > Number(yearMonth()?.[1]) * 12 + shownMonth;
      const head = center((month || year).box);
      this.controls(shot.view, { x: head.x + (forward ? 78 : -143) / shot.width, y: head.y });
      await delay(240);
      shot = await this.current(view);
      year = this.line(shot, /^\d{4}年(?:\d{1,2}月)?$/);
      month = this.line(shot, /^\d{1,2}月$/);
      if (!year || !sameMonth()) throw new Error("无法核对需要发表的月份。");
    }
    if (!clean(line.text).startsWith(scheduled.date)) {
      const dayNames = shot.lines.filter((item) => /^[日一二三四五六]$/.test(clean(item.text)) && item.box.y > year.box.y);
      const sunday = dayNames.find((item) => clean(item.text) === "日");
      const monday = dayNames.find((item) => clean(item.text) === "一");
      if (!sunday || !monday) throw new Error("无法核对日期选择器的日历网格。");
      const first = new Date(Number(scheduled.year), Number(scheduled.month) - 1, 1).getDay();
      const index = first + Number(scheduled.day) - 1;
      const xStep = center(monday.box).x - center(sunday.box).x;
      const wanted = { x: center(sunday.box).x + index % 7 * xStep,
        y: center(sunday.box).y + (1 + Math.floor(index / 7)) * 34 / shot.height };
      const day = this.line(shot, new RegExp(`^${Number(scheduled.day)}$`),
        ({ x, y }) => Math.abs(x - wanted.x) < 16 / shot.width && Math.abs(y - wanted.y) < 18 / shot.height);
      this.click(shot, day);
      await delay(230);
      ({ shot, line } = await this.dateField(view));
      if (!clean(line.text).startsWith(scheduled.date)) throw new Error("微信未选中预期日期。");
      this.click(shot, line);
      shot = await this.current(view);
    }
    return shot;
  }

  async pickTime(view, scheduled) {
    const shot = await this.calendar(view, scheduled);
    const inner = this.line(shot, /^\d{2}:\d{2}$/);
    if (!inner) throw new Error("微信日期选择器未显示时间栏。");
    this.click(shot, inner);
    this.key(shot, "selectAll");
    await this.type(shot, scheduled.hour + ":" + scheduled.minute);
    const label = this.line(shot, /^发表时间$/);
    this.click(shot, label);
  }

  async upload({ target, title, videoPath, onTransfer, beforeSubmit, assertActive = () => {}, onWaiting = () => {} }) {
    this.assertReady();
    if (!this.acceptsTarget(target)) throw new Error("请确认桌面微信的视频号账号并启用定时发表。");
    this.operation = { onWaiting, assertActive: () => {
      assertActive();
      if (!this.isAvailable()) throw new Error("桌面微信操作已暂停。");
    } };
    try {
      return await this.uploadWork({ target, title, videoPath, onTransfer, beforeSubmit });
    } finally {
      this.operation = null;
    }
  }

  async uploadWork({ target, title, videoPath, onTransfer, beforeSubmit }) {
    const shot = await this.publishingStep(() => this.openComposer());
    this.requireAccount(shot, target);
    await this.pickFile(shot, videoPath, onTransfer);
    const view = shot.view;
    const ready = await this.publishingStep(() => this.until(async () => {
      const state = await this.current(view);
      this.requireAccount(state, target);
      if (this.line(state, /上传失败|文件[过過]大|网络出错|不支持此格式/))
        throw new Error("微信拒绝了本次视频上传。");
      return this.line(state, /^封面预览$/) &&
        this.line(state, /^编辑$/, ({ x, y }) => x > 0.35 && y < 0.49) &&
        !this.line(state, /^(生成中|封面生成中)$/) && this.line(state, /^添加描述$/) ? state : null;
    }, "等待微信上传和转码完成超时。", 12 * 60_000), view);
    const originalTitle = title.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    const hasThaiNewsBrand = clean(target.name) === thaiNewsTopic.slice(1);
    const description = hasThaiNewsBrand && !originalTitle.endsWith(thaiNewsTopic)
      ? originalTitle + " " + thaiNewsTopic : originalTitle;
    await this.setDescription(ready, target, description, hasThaiNewsBrand);
    if (hasThaiNewsBrand) await this.publishingStep(() => this.selectLocation(view), view);
    const scheduled = await this.publishingStep(() => this.submitSchedule(view, target, beforeSubmit), view);
    await this.until(async () => {
      const state = await this.current(view, { readOnly: true });
      if (this.line(state, /^(请完成验证|发表失败|发表时间不合法)/))
        throw new Error("微信未接受定时发表，请核对视频号后台。");
      return this.line(state, /^(已发表|定时发表成功|定时设置成功|发表成功|发布成功)$/);
    }, "微信未提供可核对的定时发表回执，请先检查视频管理，避免重复提交。", 25000);
    return { state: "scheduled", time: scheduled.time.toISOString(), label: scheduled.value };
  }

  async setDescription(ready, target, description, topic) {
    const view = ready.view;
    const expected = clean(description);
    const exact = (shot) => shot.lines.find(({ text }) => clean(text) === expected);
    let started = false;
    let topicFinished = false;
    await this.publishingStep(async () => {
      const shot = await this.current(view);
      this.requireAccount(shot, target);
      const full = exact(shot);
      if (!full) {
        const placeholder = this.line(shot, /^添加描述$/);
        const label = this.line(shot, /^视频描述$/);
        const partial = started && label && shot.lines.find(({ text, box }) => {
          const value = clean(text);
          return value.length >= Math.min(6, expected.length) && expected.startsWith(value) &&
            box.x > label.box.x && Math.abs(box.y - label.box.y) < 0.08;
        });
        if (!placeholder && !partial) throw new Error("无法核对当前视频描述，请检查微信画面。");
        this.click(shot, placeholder || partial);
        if (partial) this.key(shot, "selectAll");
        started = true;
        await this.type(shot, description);
      }
      if (topic && !topicFinished) {
        if (full) this.click(shot, full);
        this.key(shot, "newline");
        topicFinished = true;
      }
      if (!exact(await this.current(view)))
        throw new Error("未能核对写入的完整视频描述，请检查微信画面。");
    }, view);
  }

  async submitSchedule(view, target, beforeSubmit) {
    const schedule = await this.findSchedule(view, target);
    if (schedule.radio) this.click(schedule.shot, schedule.radio);
    else if (schedule.joined) {
      const box = schedule.joined.box;
      this.controls(schedule.shot.view, { x: box.x + box.w * 0.89, y: center(box).y });
    }
    const positioned = await this.dateField(view);
    this.scroll(positioned.shot, { x: 0.73, y: 0.68 }, -360);
    const scheduled = scheduledMinute();
    await this.pickTime(view, scheduled);
    const confirmation = await this.dateField(view);
    this.requireAccount(confirmation.shot, target);
    if (clean(confirmation.line.text) !== clean(scheduled.value) || scheduled.time.getTime() <= Date.now() + 60_000)
      throw new Error("微信显示的发表时间与预计时间不符，请检查后再提交。");
    const publish = this.line(confirmation.shot, /^发表$/,
      ({ y }) => y > center(confirmation.line.box).y);
    const preview = this.line(confirmation.shot, /^手机预览$/);
    if (!publish || !preview || Math.abs(center(publish.box).y - center(preview.box).y) > 16 / confirmation.shot.height)
      throw new Error("无法核对微信的定时发表按钮。");
    beforeSubmit();
    this.click(confirmation.shot, publish);
    return scheduled;
  }
}

module.exports = { WeChatChannelsDesktop, scheduledMinute };
