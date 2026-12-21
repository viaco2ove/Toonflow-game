/**
 * 磁盘 KV 缓存（2026-12-21）。
 *
 * 用途：把「拿到很贵」的远端资源标识缓存到磁盘，让它**跨进程重启**仍然有效。
 * 典型场景：阿里百炼的专属音色 voice_id —— 创建它需要把参考音频（几百 KB base64）
 * 上传给上游；原来只存在进程内存里，后端一重启缓存就空，
 * 下一次预览就要把参考音频重新上传一遍（内容爆炸 + 触发上游限流）。
 *
 * 特点：
 * - 一个 JSON 文件存 `Map<string, { value, createdAt }>`，带 TTL；
 * - 内存里也留一份（读走内存，不做磁盘 IO）；
 * - 写盘做了合并（debounce），避免高频写把磁盘打满；
 * - 所有磁盘操作都 fail-safe：读写失败只影响「跨重启复用」，不影响主流程。
 */
import fs from "node:fs/promises";
import path from "node:path";

type Entry<T> = { value: T; createdAt: number };

export class DiskKvCache<T> {
  private mem = new Map<string, Entry<T>>();
  private loaded = false;
  private loading: Promise<void> | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  private dirty = false;

  /**
   * @param filePath 缓存文件绝对路径
   * @param ttlMs 条目有效期（毫秒）；<=0 表示永不过期
   */
  constructor(private readonly filePath: string, private readonly ttlMs: number) {}

  /** 首次访问时从磁盘加载（并发只加载一次）。 */
  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      try {
        const raw = await fs.readFile(this.filePath, "utf8");
        const parsed = JSON.parse(raw) as Record<string, Entry<T>>;
        const now = Date.now();
        for (const [key, entry] of Object.entries(parsed || {})) {
          if (!entry || typeof entry !== "object") continue;
          if (this.ttlMs > 0 && now - Number(entry.createdAt || 0) > this.ttlMs) continue;
          this.mem.set(key, { value: entry.value, createdAt: Number(entry.createdAt || now) });
        }
      } catch {
        /* 文件不存在 / 解析失败 → 从空缓存开始 */
      }
      this.loaded = true;
      this.loading = null;
    })();
    return this.loading;
  }

  /** 读（命中返回 value，否则 undefined）。 */
  async get(key: string): Promise<T | undefined> {
    await this.ensureLoaded();
    const entry = this.mem.get(key);
    if (!entry) return undefined;
    if (this.ttlMs > 0 && Date.now() - entry.createdAt > this.ttlMs) {
      this.mem.delete(key);
      this.dirty = true;
      this.scheduleSave();
      return undefined;
    }
    return entry.value;
  }

  /** 写。 */
  async set(key: string, value: T): Promise<void> {
    await this.ensureLoaded();
    this.mem.set(key, { value, createdAt: Date.now() });
    this.dirty = true;
    this.scheduleSave();
  }

  /** 删。 */
  async delete(key: string): Promise<void> {
    await this.ensureLoaded();
    this.mem.delete(key);
    this.dirty = true;
    this.scheduleSave();
  }

  /** 当前条目数（测试/观测用）。 */
  get size(): number {
    return this.mem.size;
  }

  /** 合并写盘：1 秒内的多次写只落一次盘。 */
  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flush();
    }, 1000);
    // 不阻止进程退出
    this.saveTimer.unref?.();
  }

  /** 立即落盘（进程退出前调用）。 */
  async flush(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    try {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const payload: Record<string, Entry<T>> = {};
      for (const [key, entry] of this.mem.entries()) payload[key] = entry;
      await fs.writeFile(this.filePath, JSON.stringify(payload), "utf8");
    } catch {
      /* 落盘失败只影响跨重启复用，忽略 */
    }
  }
}

/** 缓存文件的默认落点：进程工作目录下的 .cache/。 */
export function defaultDiskCachePath(fileName: string): string {
  return path.join(process.cwd(), ".cache", fileName);
}
