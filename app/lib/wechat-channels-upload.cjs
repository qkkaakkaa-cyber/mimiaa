const sameTarget = (a, b) => a?.name === b?.name && a?.avatar === b?.avatar;

class WeChatChannelsUpload {
  constructor({ store, account, receivedWork, page, canRun, reportWork }) {
    Object.assign(this, { store, account, receivedWork, page, canRun, reportWork });
    this.active = null;
    this.loginWindow = null;
    this.reporting = false;
  }

  group(owner) {
    return this.store.data.wechatChannelsUploads?.[owner] || { enabled: false, jobs: {} };
  }

  save(owner, group) {
    const previous = this.store.data.wechatChannelsUploads;
    this.store.data.wechatChannelsUploads = { ...previous, [owner]: group };
    try {
      this.store.flush();
    } catch (error) {
      this.store.data.wechatChannelsUploads = previous;
      throw error;
    }
  }

  mark(owner, id, state, note) {
    const group = this.group(owner);
    this.save(owner, {
      ...group,
      jobs: { ...group.jobs, [id]: { ...group.jobs[id], state, note } },
    });
  }

  status(works) {
    const owner = this.account();
    if (!owner) return null;
    const group = this.group(owner);
    const jobs = Object.fromEntries(works.map(({ id }) => {
      const job = group.jobs[id];
      if (!job) return [id, { state: "received" }];
      if (job.state === "uploading" && (this.active?.id !== id || this.active.owner !== owner))
        return [id, { state: "review", note: "上次上传中断，请先核对视频号草稿箱。" }];
      if (job.state === "queued" && !sameTarget(job.target, group.target))
        return [id, { state: "review", note: "视频号已更换，请确认目标后重新排队。" }];
      return [id, { state: job.state, note: job.note }];
    }));
    return { enabled: group.enabled, name: group.target?.name, error: group.error, jobs };
  }

  async open() {
    const owner = this.account();
    if (!owner) throw new Error("请先连接泰国 KPOS。");
    if (this.active) throw new Error("正在处理视频号上传，请等当前作品处理结束。");
    if (this.loginWindow?.owner === owner && !this.loginWindow.window.isDestroyed()) {
      this.loginWindow.window.show();
      return;
    }
    if (this.loginWindow && !this.loginWindow.window.isDestroyed())
      this.loginWindow.window.destroy();
    const window = this.page.open(owner);
    this.loginWindow = { owner, window };
    try {
      await this.page.load(window, "/");
    } catch (error) {
      if (!window.isDestroyed()) window.destroy();
      throw error;
    }
  }

  async enable() {
    const owner = this.account();
    const login = this.loginWindow;
    if (!owner || login?.owner !== owner || login.window.isDestroyed())
      throw new Error("请先打开视频号助手并确认登录账号。");
    const target = await this.page.readAccount(login.window);
    if (this.account() !== owner || this.loginWindow !== login || login.window.isDestroyed() || this.active)
      throw new Error("请等当前上传完成，再启用或更换视频号。");
    const group = this.group(owner);
    const jobs = Object.fromEntries(Object.entries(group.jobs).map(([id, job]) =>
      [id, job.state === "queued" && !job.target ? { ...job, target } : job]));
    this.save(owner, { ...group, enabled: true, target, error: "", jobs });
    login.window.destroy();
    this.loginWindow = null;
  }

  disable() {
    const owner = this.account();
    if (owner) this.save(owner, { ...this.group(owner), enabled: false, error: "" });
  }

  enqueue(owner, id, manual = false) {
    const group = this.group(owner);
    const previous = group.jobs[id];
    if (owner !== this.account() ||
        (previous && (!manual || previous.state === "saved" || this.active?.id === id)))
      return;
    this.save(owner, {
      ...group,
      jobs: {
        ...group.jobs,
        [id]: { state: "queued", target: group.enabled ? group.target : null, queuedAt: new Date().toISOString(),
          reportToKpos: !manual || previous?.reportToKpos === true },
      },
    });
  }

  async queueExisting(id) {
    const owner = this.account();
    if (!owner || !this.group(owner).enabled)
      throw new Error("请先启用视频号自动上传。");
    await this.receivedWork(id);
    this.enqueue(owner, id, true);
  }

  uploadReport(owner, id, job, group) {
    if (job.state === "uploading" && (this.active?.id !== id || this.active.owner !== owner)) {
      return { state: "review", note: "上次上传中断，请核对视频号草稿箱。" };
    }
    if (job.state === "queued" && (!group.enabled || group.error || !sameTarget(job.target, group.target))) {
      return { state: "paused", note: group.error ||
        (!group.enabled ? "微响的自动上传已关闭。" : "视频号已更换，请确认目标后重新排队。") };
    }
    return { state: job.state, note: job.note || "" };
  }

  async syncReports() {
    const owner = this.account();
    if (!owner || !this.reportWork || this.reporting || !this.canRun()) return;
    this.reporting = true;
    try {
      const group = this.group(owner);
      for (const [id, job] of Object.entries(group.jobs)) {
        if (this.account() !== owner) return;
        if (!job.reportToKpos) continue;
        const report = this.uploadReport(owner, id, job, group);
        const stamp = JSON.stringify(report);
        if (job.reported === stamp) continue;
        await this.reportWork(owner, id, report);
        const latest = this.group(owner);
        if (latest.jobs[id] === job) {
          this.save(owner, { ...latest, jobs: { ...latest.jobs, [id]: { ...job, reported: stamp } } });
        }
      }
    } finally {
      this.reporting = false;
    }
  }

  async poll() {
    const owner = this.account();
    if (!owner || this.active || !this.canRun()) return;
    if (this.loginWindow?.owner === owner && !this.loginWindow.window.isDestroyed()) return;
    const group = this.group(owner);
    if (!group.enabled || group.error) return;
    const next = Object.entries(group.jobs)
      .filter(([, job]) => job.state === "queued" && sameTarget(job.target, group.target))
      .sort(([, a], [, b]) => a.queuedAt.localeCompare(b.queuedAt))[0];
    if (!next) return;
    const [id, { target }] = next;
    this.active = { owner, id };
    let transferred = false;
    try {
      let work;
      try {
        work = await this.receivedWork(id);
      } catch {
        this.mark(owner, id, "failed", "本机成片或标题无法读取，请检查素材。");
        return;
      }
      await this.page.upload({
        owner,
        target,
        title: work.title,
        videoPath: work.videoPath,
        onTransfer: () => {
          const current = this.group(owner);
          if (this.account() !== owner || !current.enabled ||
              !sameTarget(target, current.target) || !this.canRun())
            throw new Error("视频号自动上传已暂停。");
          this.mark(owner, id, "uploading");
          transferred = true;
        },
      });
      this.mark(owner, id, "saved");
    } catch (error) {
      if (transferred) {
        this.mark(owner, id, "review", error.message);
        const current = this.group(owner);
        if (current.enabled) {
          this.save(owner, {
            ...current, error: "上一条作品需要核对。检查视频号草稿箱后，可确认账号并继续。",
          });
        }
      } else if (owner === this.account() && this.group(owner).enabled && this.canRun()) {
        this.save(owner, { ...this.group(owner), error: error.message });
      }
    } finally {
      this.active = null;
    }
  }
}

module.exports = { WeChatChannelsUpload };
